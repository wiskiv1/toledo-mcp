import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type APIResponse, type Browser, type BrowserContext, type Page } from 'playwright';
import { config } from '../config.js';
import { log } from '../log.js';

// ---------------------------------------------------------------------------
// Shared browser: one Chromium process, one BrowserContext (cookie jar) per user.
// ---------------------------------------------------------------------------
let browserPromise: Promise<Browser> | null = null;

function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const p = chromium.launch({ headless: config.headless, args: ['--disable-dev-shm-usage'] });
    browserPromise = p;
    p.then(
      b => b.on('disconnected', () => {
        log.warn('browser disconnected');
        if (browserPromise === p) browserPromise = null;
      }),
      () => { if (browserPromise === p) browserPromise = null; },
    );
  }
  return browserPromise;
}

export async function closeBrowser(): Promise<void> {
  const p = browserPromise;
  browserPromise = null;
  if (p) await (await p).close().catch(() => {});
}

// ---------------------------------------------------------------------------
// Selectors observed on idp.kuleuven.be (Dec 2026).
// ---------------------------------------------------------------------------
const SEL = {
  /** First IdP screen: "Log in met KU Leuven Authenticator". Renders ~3 s after load. */
  authenticatorLogin: '#btnnextauthlogin',
  rememberDevice: '#__Host-rememberDevice',
  /** Second IdP screen, shown behind the QR modal; clicking it (re)opens the QR. */
  scanButton: '#btn-nextauth-scan',
  /** The QR is an <img data:...> wrapped in a deep link that opens the Authenticator app. */
  qrLink: 'a[href*="/apps/authenticator/"]',
  /** Any open Bootstrap modal (the QR modal fades in on its own after the first click). */
  openModal: '.modal.show',
};

const KULOKET_ORIGIN = 'https://webwsp.aps.kuleuven.be';
const KULOKET_TIMETABLE_PATH = '/sap/opu/odata/sap/ZC_EP_SCHEDULE_SRV/';

export type SessionState =
  | 'idle'           // nothing started yet
  | 'starting'       // browser is driving towards the QR screen
  | 'awaiting_scan'  // QR is ready, waiting for the user to approve on their phone
  | 'authenticated'  // logged in, API calls work
  | 'login_failed'   // QR attempt timed out or the flow broke
  | 'expired'        // was logged in, Toledo/IdP session ended
  | 'closed';        // closed (idle timeout, logout, shutdown)

export class NotAuthenticatedError extends Error {}

export class ToledoApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ToledoUser {
  id: string;
  userName?: string;
  name?: string;
}

export interface QrSnapshot {
  png: Buffer;
  deepLink: string;
  version: number;
  updatedAt: number;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const fileExists = (p: string) => stat(p).then(() => true, () => false);

export class ToledoSession {
  state: SessionState = 'idle';
  lastError?: string;
  lastActivity = Date.now();
  /** Secret id in the login-page URL. Rotated for every login attempt. */
  loginId?: string;
  qr?: QrSnapshot;
  user?: ToledoUser;
  authenticatedAt?: number;

  private context?: BrowserContext;
  private page?: Page;
  private loginStartedAt = 0;
  private lastProgressAt = 0;
  private pollTimer?: NodeJS.Timeout;
  private pollBusy = false;
  private keepaliveTimer?: NodeJS.Timeout;
  private waiters: Array<() => void> = [];
  private lock: Promise<unknown> = Promise.resolve();

  private readonly storagePath?: string;

  /** Name used in log lines (never contains a secret). */
  readonly label: string;

  /**
   * @param userKey the authenticated MCP user (used for ACCOUNT_PINS and the persisted file name)
   * @param opts.label log name, defaults to userKey
   * @param opts.persist save the cookie jar to PERSIST_SESSIONS_DIR (default true; thread scope never does)
   */
  constructor(readonly userKey: string, opts: { label?: string; persist?: boolean } = {}) {
    this.label = opts.label ?? userKey;
    // User ids can be emails or JWT subjects: hash them into a safe, fixed-length file name.
    const fileId = createHash('sha256').update(userKey).digest('hex').slice(0, 32);
    this.storagePath = config.persistDir && opts.persist !== false ? path.join(config.persistDir, `${fileId}.json`) : undefined;
  }

  /** Bring back a persisted login (cookie jar on disk) without a QR. */
  restore(): Promise<boolean> {
    return this.exclusive(async () => {
      if (this.state !== 'idle' || !this.storagePath || !(await fileExists(this.storagePath))) return false;
      try {
        await this.ensurePage();
        if (await this.probeAuth()) {
          await this.onAuthenticated();
          return (this.state as SessionState) === 'authenticated';
        }
        log.info(`[${this.label}] persisted session no longer valid`);
        await this.context?.clearCookies();
      } catch (err) {
        log.warn(`[${this.label}] restore failed: ${errMsg(err)}`);
      }
      return false;
    });
  }

  // ------------------------------------------------------------------ public

  get loginUrl(): string | undefined {
    return this.loginId ? `${config.publicBaseUrl}/login/${this.loginId}` : undefined;
  }

  touch(): void {
    this.lastActivity = Date.now();
  }

  /** The logged-in user, or a NotAuthenticatedError telling the agent what to do. */
  requireUser(): ToledoUser {
    if (this.state !== 'authenticated' || !this.user) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    return this.user;
  }

  /**
   * Start (or reuse) a QR login attempt. Resolves once the QR is ready, or once
   * we are authenticated (silent SSO / still-valid session).
   */
  startLogin(): Promise<void> {
    return this.exclusive(async () => {
      if (this.state === 'closed') throw new Error('session is closed');
      if (this.state === 'authenticated' && (await this.probeAuth())) return; // nothing to do
      if (this.state === 'awaiting_scan' && this.qr && !this.loginTimedOut()) return; // reuse live attempt

      this.stopPolling();
      this.qr = undefined;
      this.lastError = undefined;
      this.loginId = randomBytes(24).toString('base64url');
      this.loginStartedAt = this.lastProgressAt = Date.now();
      this.setState('starting');

      try {
        const page = await this.ensurePage();
        await page.goto(config.toledoBaseUrl + '/', { waitUntil: 'domcontentloaded' });
        const outcome = await this.driveToQr(45_000);
        if (outcome === 'authenticated') {
          await this.onAuthenticated();
          return;
        }
        this.setState('awaiting_scan');
        this.pollTimer = setInterval(() => void this.pollLogin(), 1500);
        log.info(`[${this.label}] QR ready, waiting for scan`);
      } catch (err) {
        this.fail(`could not reach the QR screen: ${errMsg(err)}`);
        throw err;
      }
    });
  }

  /** Wait until the login attempt is no longer pending, or `ms` elapses. */
  async waitForLogin(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while ((this.state === 'starting' || this.state === 'awaiting_scan') && Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, Math.min(1000, deadline - Date.now()));
        this.waiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
  }

  /**
   * GET a Blackboard Learn public REST endpoint with the browser's cookies.
   * `path` is relative to /learn/api/public (e.g. "/v1/users/me") or a full
   * "/learn/api/public/..." path as returned in paging.nextPage.
   */
  async api<T = any>(path: string, params?: Record<string, string | number | boolean | undefined>): Promise<T> {
    if (this.state !== 'authenticated') throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    let res = await this.rawGet(path, params);
    if (isAuthFailure(res)) {
      log.info(`[${this.label}] API said unauthenticated, trying silent re-auth`);
      if (await this.silentReauth()) {
        res = await this.rawGet(path, params);
      }
      if (isAuthFailure(res)) {
        this.markExpired('Toledo session expired');
        throw new NotAuthenticatedError(this.notAuthenticatedMessage());
      }
    }
    if (!res.ok()) {
      const body = (await res.text().catch(() => '')).slice(0, 300);
      throw new ToledoApiError(res.status(), `Toledo API ${res.status()} for ${path}: ${body}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Development only (DEBUG_TOOLS): open a KU Leuven URL in a scratch tab of this user's
   * context and report what loaded, including JSON XHR responses. Used to discover endpoints.
   */
  async debugBrowse(url: string, waitMs = 6000) {
    const host = new URL(url).hostname;
    if (!/(^|\.)(kuleuven\.(be|cloud)|kuloket\.be)$/.test(host)) throw new Error('debugBrowse only opens KU Leuven URLs');
    if (!this.context) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    const page = await this.context.newPage();
    const json: Array<{ method: string; url: string; status: number; body: string }> = [];
    page.on('response', async r => {
      const ct = r.headers()['content-type'] ?? '';
      if (!/json/.test(ct) && !/\/sap\/opu\/|\$batch/.test(r.url())) return;
      const body = await r.text().catch(() => '');
      json.push({ method: r.request().method(), url: r.url(), status: r.status(), body: body.slice(0, 6000) });
    });
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(waitMs);
      const text = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
      const links = await page.evaluate(() =>
        [...document.querySelectorAll('a[href]')].slice(0, 80).map(a => `${(a as HTMLAnchorElement).innerText.trim().slice(0, 60)} -> ${(a as HTMLAnchorElement).href}`),
      );
      return { finalUrl: page.url(), title: await page.title(), text, links, json: json.slice(0, 40) };
    } finally {
      await page.close().catch(() => {});
    }
  }

  /**
   * Download a file from the Toledo origin (API download endpoints or /bbcswebdav/ links)
   * with this user's cookies. Redirects are followed; size is capped.
   */
  async download(pathOrUrl: string, maxBytes: number): Promise<Buffer> {
    if (this.state !== 'authenticated' || !this.context) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    const origin = new URL(config.toledoBaseUrl).origin;
    const url = new URL(pathOrUrl, origin);
    if (url.origin !== origin) throw new Error('refusing to download from outside Toledo');
    const get = () => this.context!.request.get(url.toString(), { failOnStatusCode: false, timeout: 120_000, maxRedirects: 10 });
    const authLost = (r: APIResponse) => r.status() === 401 || /idp\.kuleuven\.be|auth-saml|webapps\/login/.test(r.url());
    let res = await get();
    if (authLost(res)) {
      if (await this.silentReauth()) res = await get();
      if (authLost(res)) {
        this.markExpired('Toledo session expired');
        throw new NotAuthenticatedError(this.notAuthenticatedMessage());
      }
    }
    if (!res.ok()) throw new ToledoApiError(res.status(), `download failed with HTTP ${res.status()}`);
    const declared = Number(res.headers()['content-length'] ?? 0);
    if (declared > maxBytes) throw new ToledoApiError(413, `file is ${Math.round(declared / 1e6)} MB, above the ${Math.round(maxBytes / 1e6)} MB limit; open it in Toledo`);
    const body = await res.body();
    if (body.length > maxBytes) throw new ToledoApiError(413, `file is above the ${Math.round(maxBytes / 1e6)} MB limit; open it in Toledo`);
    return body;
  }

  /**
   * GET from KU Loket's lecture-timetable OData service, and nothing else in KU Loket:
   * the path allowlist keeps the ISP, IER (exams), finances, etc. out of reach.
   * Establishes the KU Loket session through SSO on first use.
   */
  async kuloketTimetableGet(pathAndQuery: string): Promise<any> {
    if (this.state !== 'authenticated' || !this.context) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    if (!pathAndQuery.startsWith(KULOKET_TIMETABLE_PATH) || pathAndQuery.includes('..') || pathAndQuery.includes('$batch')) {
      throw new Error('only the KU Loket timetable service may be queried');
    }
    const url = KULOKET_ORIGIN + pathAndQuery;
    const get = () => this.context!.request.get(url, { failOnStatusCode: false, timeout: 30_000, maxRedirects: 0, headers: { Accept: 'application/json' } });
    const ok = (r: APIResponse) => r.status() === 200 && /json/.test(r.headers()['content-type'] ?? '');
    let res = await get();
    if (!ok(res)) res = await this.kuloketSso(get, ok);
    if (!ok(res)) throw new ToledoApiError(res.status(), `KU Loket timetable returned HTTP ${res.status()} (${res.headers()['content-type'] ?? 'no content type'})`);
    // SAP sometimes sends Latin-1 while declaring UTF-8.
    const bytes = await res.body();
    let txt = bytes.toString('utf8');
    if (txt.includes('\uFFFD')) txt = bytes.toString('latin1');
    return JSON.parse(txt);
  }

  /**
   * Open KU Loket in a scratch tab so SAML SSO (still-valid IdP session) sets its cookies,
   * retrying the request until it succeeds or ~30 s pass.
   */
  private kuloketSso(get: () => Promise<APIResponse>, ok: (r: APIResponse) => boolean): Promise<APIResponse> {
    return this.exclusive(async () => {
      const page = await this.context!.newPage();
      try {
        await page.goto(`${KULOKET_ORIGIN}/sap/bc/ui2/flp`, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        const deadline = Date.now() + 30_000;
        let res = await get();
        while (!ok(res) && Date.now() < deadline) {
          if (await page.locator(SEL.authenticatorLogin).isVisible().catch(() => false)) {
            this.markExpired('KU Leuven SSO session expired');
            throw new NotAuthenticatedError(this.notAuthenticatedMessage());
          }
          await sleep(1000);
          res = await get();
        }
        return res;
      } finally {
        await page.close().catch(() => {});
      }
    });
  }

  /** Development only (DEBUG_TOOLS): GET a KU Leuven URL with this user's cookies. */
  async debugFetch(url: string, maxChars = 400_000) {
    const host = new URL(url).hostname;
    if (!/(^|\.)(kuleuven\.(be|cloud)|kuloket\.be)$/.test(host)) throw new Error('debugFetch only opens KU Leuven URLs');
    if (!this.context) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    const res = await this.context.request.get(url, { failOnStatusCode: false, timeout: 30_000, headers: { Accept: 'application/json, */*' } });
    const body = await res.text().catch(() => '');
    return { status: res.status(), url: res.url(), contentType: res.headers()['content-type'], length: body.length, body: body.slice(0, maxChars) };
  }

  async close(reason: string, opts: { logout?: boolean; keepPersisted?: boolean } = {}): Promise<void> {
    if (this.state === 'closed') return;
    if (this.storagePath && !opts.keepPersisted) await rm(this.storagePath, { force: true }).catch(() => {});
    log.info(`[${this.label}] closing session: ${reason}`);
    this.stopPolling();
    this.stopKeepalive();
    const ctx = this.context;
    this.context = undefined;
    this.page = undefined;
    this.qr = undefined;
    this.loginId = undefined;
    this.user = undefined;
    this.lastError = reason;
    this.setState('closed');
    if (ctx) {
      if (opts.logout) {
        // Best effort: end the Blackboard and IdP sessions server-side too.
        for (const url of [`${config.toledoBaseUrl}/webapps/login/?action=logout`, 'https://idp.kuleuven.be/idp/profile/Logout']) {
          await ctx.request.get(url, { timeout: 10_000, failOnStatusCode: false }).catch(() => {});
        }
      }
      await ctx.close().catch(() => {});
    }
  }

  status() {
    return {
      state: this.state,
      user: this.user ? { name: this.user.name, userName: this.user.userName } : undefined,
      loginUrl: this.state === 'awaiting_scan' || this.state === 'starting' ? this.loginUrl : undefined,
      qrAgeSeconds: this.qr ? Math.round((Date.now() - this.qr.updatedAt) / 1000) : undefined,
      loggedInMinutes: this.authenticatedAt ? Math.round((Date.now() - this.authenticatedAt) / 60_000) : undefined,
      idleTimeoutMinutesLeft: Math.max(0, Math.round((config.idleTimeoutMs - (Date.now() - this.lastActivity)) / 60_000)),
      lastError: this.lastError,
    };
  }

  notAuthenticatedMessage(): string {
    switch (this.state) {
      case 'starting':
      case 'awaiting_scan':
        return `Login in progress: the user still has to approve it at ${this.loginUrl}. Call login_status with wait_seconds to wait.`;
      case 'expired':
        return 'The Toledo session expired. Call login_start to log in again (a new QR scan is needed).';
      case 'login_failed':
        return `The last login attempt failed (${this.lastError}). Call login_start to try again.`;
      default:
        return 'Not logged in to Toledo. Call login_start first.';
    }
  }

  // ----------------------------------------------------------------- browser

  private async ensurePage(): Promise<Page> {
    if (!this.context || !this.context.browser()?.isConnected()) {
      const browser = await getBrowser();
      const persisted = this.storagePath && (await fileExists(this.storagePath)) ? this.storagePath : undefined;
      this.context = await browser.newContext({
        storageState: persisted,
        locale: 'nl-BE',
        timezoneId: 'Europe/Brussels',
        viewport: { width: 1280, height: 900 },
      });
      this.page = undefined;
    }
    if (!this.page || this.page.isClosed()) {
      this.page = await this.context.newPage();
    }
    return this.page;
  }

  private isAppUrl(url: string): boolean {
    return url.startsWith(config.toledoBaseUrl + '/') && !url.includes('/auth-saml/') && !url.includes('/webapps/login');
  }

  private async visible(selector: string): Promise<boolean> {
    return this.page!.locator(selector).filter({ visible: true }).first().isVisible().catch(() => false);
  }

  /** Short, non-fatal click: the polling loop retries on the next tick anyway. */
  private async tryClick(selector: string): Promise<void> {
    await this.page!.locator(selector).filter({ visible: true }).first().click({ timeout: 3000 }).catch(err => {
      log.info(`[${this.label}] click ${selector} skipped: ${errMsg(err).split('\n')[0]}`);
    });
  }

  /** One step through the IdP screens. Returns true if a QR is now captured. */
  private async advanceIdp(): Promise<boolean> {
    if (await this.visible(SEL.qrLink)) {
      await this.captureQr();
      return true;
    }
    if (await this.visible(SEL.openModal)) return false; // QR modal still animating in
    if (await this.visible(SEL.scanButton)) {
      await this.tryClick(SEL.scanButton);
    } else if (await this.visible(SEL.authenticatorLogin)) {
      if (config.rememberDevice) await this.page!.locator(SEL.rememberDevice).check({ timeout: 3000 }).catch(() => {});
      await this.tryClick(SEL.authenticatorLogin);
    }
    return false;
  }

  /** Click through the IdP until a QR is visible or we land in Blackboard already logged in. */
  private async driveToQr(timeoutMs: number): Promise<'qr' | 'authenticated'> {
    const page = this.page!;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const url = page.url();
      if (url === 'about:blank') {
        await page.goto(config.toledoBaseUrl + '/', { waitUntil: 'domcontentloaded' });
      } else if (this.isAppUrl(url)) {
        if (await this.probeAuth()) return 'authenticated';
      } else if (await this.advanceIdp()) {
        return 'qr';
      }
      await sleep(500);
    }
    throw new Error(`timed out on ${page.url()}`);
  }

  private async captureQr(): Promise<void> {
    // The page also holds hidden copies of the deep link; only the visible one is current.
    const link = this.page!.locator(SEL.qrLink).filter({ visible: true }).first();
    const deepLink = (await link.getAttribute('href')) ?? '';
    if (this.qr && this.qr.deepLink === deepLink) return; // unchanged
    const src = (await link.locator('img').first().getAttribute('src').catch(() => null)) ?? '';
    const png = src.startsWith('data:image/png;base64,')
      ? Buffer.from(src.slice('data:image/png;base64,'.length), 'base64')
      : await link.screenshot();
    this.qr = { png, deepLink, version: (this.qr?.version ?? 0) + 1, updatedAt: Date.now() };
    this.lastProgressAt = Date.now();
  }

  /** Runs every 1.5 s while a QR is shown: detect approval, refresh/restart a stale QR. */
  private async pollLogin(): Promise<void> {
    if (this.state !== 'awaiting_scan' || this.pollBusy) return;
    this.pollBusy = true;
    try {
      if (this.loginTimedOut()) {
        this.fail('the QR was not scanned in time');
        return;
      }
      const page = this.page;
      if (!page || page.isClosed()) {
        this.fail('browser page disappeared');
        return;
      }
      const url = page.url();
      if (url === 'about:blank') {
        // Known pitfall: the redirect after scanning can drop the page context.
        await page.goto(config.toledoBaseUrl + '/', { waitUntil: 'domcontentloaded' });
        return;
      }
      if (this.isAppUrl(url)) {
        if (await this.probeAuth()) await this.exclusive(() => this.onAuthenticated());
        return;
      }
      if (await this.advanceIdp()) {
        this.lastProgressAt = Date.now();
        return;
      }
      // Mid-redirect or an unknown screen (e.g. an "expired" message). Restart the IdP flow if stuck.
      if (Date.now() - this.lastProgressAt > 20_000) {
        log.info(`[${this.label}] login page stuck on ${url}, restarting IdP flow`);
        this.lastProgressAt = Date.now();
        await page.goto(config.toledoBaseUrl + '/', { waitUntil: 'domcontentloaded' });
      }
    } catch (err) {
      log.warn(`[${this.label}] poll error: ${errMsg(err)}`);
    } finally {
      this.pollBusy = false;
    }
  }

  private async onAuthenticated(): Promise<void> {
    if (this.state === 'authenticated' || this.state === 'closed') return;
    this.stopPolling();
    const me = await this.rawGet('/v1/users/me');
    if (!me.ok()) throw new Error(`users/me returned ${me.status()}`);
    const data: any = await me.json();
    const account = String(data.userName ?? '').toLowerCase();
    const pinned = config.accountPins.get(this.userKey);
    if (pinned && account !== pinned) {
      // Optional pin (ACCOUNT_PINS): this MCP user may only use one specific KU Leuven account.
      log.warn(`[${this.label}] login by an account other than the pinned one rejected`);
      await this.context?.clearCookies().catch(() => {});
      if (this.storagePath) await rm(this.storagePath, { force: true }).catch(() => {});
      this.fail('the QR was approved by a different KU Leuven account than the one this user is pinned to');
      return;
    }
    this.user = {
      id: data.id,
      userName: data.userName,
      name: [data.name?.given, data.name?.family].filter(Boolean).join(' ') || undefined,
    };
    this.qr = undefined;
    this.authenticatedAt = Date.now();
    this.lastError = undefined;
    this.setState('authenticated');
    this.startKeepalive();
    await this.persist();
    log.info(`[${this.label}] authenticated as ${this.user.userName ?? this.user.id}`);
    // Park the tab: the Ultra SPA burns CPU and we only need the cookies.
    await this.page?.goto('about:blank').catch(() => {});
  }

  /** Re-run SAML in the existing context; succeeds without a QR while the IdP session (4-12 h) lives. */
  private silentReauth(): Promise<boolean> {
    return this.exclusive(async () => {
      if (this.state !== 'authenticated') return false;
      try {
        const page = await this.ensurePage();
        await page.goto(config.toledoBaseUrl + '/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (this.isAppUrl(page.url()) && (await this.probeAuth())) {
            log.info(`[${this.label}] silent re-auth succeeded`);
            await page.goto('about:blank').catch(() => {});
            return true;
          }
          if ((await this.visible(SEL.authenticatorLogin)) || (await this.visible(SEL.qrLink))) return false;
          await sleep(500);
        }
      } catch (err) {
        log.warn(`[${this.label}] silent re-auth error: ${errMsg(err)}`);
      }
      return false;
    });
  }

  // ---------------------------------------------------------------- http/api

  private rawGet(path: string, params?: Record<string, string | number | boolean | undefined>): Promise<APIResponse> {
    if (!this.context) throw new NotAuthenticatedError(this.notAuthenticatedMessage());
    if (!path.startsWith('/') || path.includes('..') || path.startsWith('//')) throw new Error(`bad API path: ${path}`);
    const full = path.startsWith('/learn/api/public/') ? path : `/learn/api/public${path}`;
    const url = new URL(config.toledoBaseUrl + full);
    if (url.origin !== new URL(config.toledoBaseUrl).origin) throw new Error(`bad API path: ${path}`);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    return this.context.request.get(url.toString(), {
      headers: { Accept: 'application/json' },
      maxRedirects: 0,
      failOnStatusCode: false,
      timeout: 30_000,
    });
  }

  private async probeAuth(): Promise<boolean> {
    try {
      const res = await this.rawGet('/v1/users/me');
      return res.status() === 200;
    } catch {
      return false;
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(async () => {
      if (this.state !== 'authenticated') return;
      try {
        const res = await this.rawGet('/v1/users/me');
        if (isAuthFailure(res) && !(await this.silentReauth())) this.markExpired('Toledo session expired (keepalive)');
        else await this.persist();
      } catch (err) {
        log.warn(`[${this.label}] keepalive error: ${errMsg(err)}`);
      }
    }, config.keepaliveMs);
  }

  // ------------------------------------------------------------------- utils

  /** Save the cookie jar if PERSIST_SESSIONS_DIR is set (0600, user-only). */
  private async persist(): Promise<void> {
    if (!this.storagePath || !this.context || this.state !== 'authenticated') return;
    try {
      await mkdir(path.dirname(this.storagePath), { recursive: true, mode: 0o700 });
      await this.context.storageState({ path: this.storagePath });
      await chmod(this.storagePath, 0o600).catch(() => {});
    } catch (err) {
      log.warn(`[${this.label}] could not persist session: ${errMsg(err)}`);
    }
  }

  private loginTimedOut(): boolean {
    return Date.now() - this.loginStartedAt > config.loginTimeoutMs;
  }

  private fail(reason: string): void {
    log.warn(`[${this.label}] login failed: ${reason}`);
    this.stopPolling();
    this.qr = undefined;
    this.lastError = reason;
    this.setState('login_failed');
    void this.page?.goto('about:blank').catch(() => {});
  }

  private markExpired(reason: string): void {
    if (this.state !== 'authenticated') return;
    log.info(`[${this.label}] ${reason}`);
    this.stopKeepalive();
    this.user = undefined;
    this.authenticatedAt = undefined;
    this.lastError = reason;
    this.setState('expired');
  }

  private setState(s: SessionState): void {
    this.state = s;
    const w = this.waiters;
    this.waiters = [];
    w.forEach(fn => fn());
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  /** Serialize browser-driving operations for this session. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }
}

function isAuthFailure(res: APIResponse): boolean {
  const s = res.status();
  if (s === 401) return true;
  if (s >= 300 && s < 400) {
    const loc = res.headers()['location'] ?? '';
    return /idp\.kuleuven\.be|auth-saml|webapps\/login/.test(loc);
  }
  return false;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
