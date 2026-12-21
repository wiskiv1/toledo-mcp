import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { log } from '../log.js';
import { closeBrowser, errMsg, NotAuthenticatedError, ToledoSession } from './session.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Prefix of thread-mode session tokens, so they are recognisable in logs and client configs. */
const THREAD_TOKEN_PREFIX = 'tls_';

export class TooManySessionsError extends Error {}

/**
 * Keeps the open Toledo sessions. Sessions close after `IDLE_TIMEOUT_MINUTES` without a tool call.
 *
 * - SESSION_SCOPE=user: one session per authenticated MCP user (not per MCP connection), so a
 *   client reconnecting or opening a new chat does not force a new QR scan.
 * - SESSION_SCOPE=thread: every login_start makes a new session with its own random token. The
 *   agent passes that token with every tool call, so a session belongs to one chat (of one user).
 *   Nothing is written to disk. Only a hash of the token is kept.
 */
export class SessionManager {
  private sessions = new Map<string, ToledoSession>();
  private sweeper: NodeJS.Timeout;

  constructor() {
    this.sweeper = setInterval(() => void this.sweep(), 30_000);
    this.sweeper.unref();
  }

  /** Get (or create) the user's session and count this as activity. User scope only. */
  forUser(userKey: string): ToledoSession {
    let s = this.sessions.get(userKey);
    if (!s || s.state === 'closed') {
      this.checkCapacity();
      s = new ToledoSession(userKey);
      this.sessions.set(userKey, s);
    }
    s.touch();
    return s;
  }

  /** Thread scope: make a new session and the token that names it. */
  newThread(userKey: string): { token: string; session: ToledoSession } {
    this.checkCapacity();
    const token = THREAD_TOKEN_PREFIX + randomBytes(24).toString('base64url');
    const key = threadKey(userKey, token);
    const s = new ToledoSession(userKey, { label: `${userKey}/${key.slice(-8)}`, persist: false });
    this.sessions.set(key, s);
    s.touch();
    return { token, session: s };
  }

  /** Thread scope: the session a token names, counted as activity. Throws if it is unknown or closed. */
  forThread(userKey: string, token: string | undefined): ToledoSession {
    if (!token) throw new NotAuthenticatedError('Missing the "session" argument. Call login_start (without "session") to log in and get a session token, then pass it to every Toledo tool.');
    const s = this.sessions.get(threadKey(userKey, token));
    if (!s || s.state === 'closed') {
      throw new NotAuthenticatedError('Unknown or expired session token (sessions end after logout or inactivity). Call login_start without "session" to log in again and use the new token.');
    }
    s.touch();
    return s;
  }

  byLoginId(loginId: string): ToledoSession | undefined {
    for (const s of this.sessions.values()) if (s.loginId && s.loginId === loginId) return s;
    return undefined;
  }

  /** Close the session of a user (user scope) or of a thread token (thread scope). */
  async close(userKey: string, reason: string, opts: { logout?: boolean; threadToken?: string } = {}): Promise<boolean> {
    const key = opts.threadToken !== undefined ? threadKey(userKey, opts.threadToken) : userKey;
    const s = this.sessions.get(key);
    if (!s || s.state === 'closed') return false;
    await s.close(reason, { logout: opts.logout });
    this.sessions.delete(key);
    return true;
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.values()].map(s => s.close('server shutdown', { keepPersisted: true })));
    this.sessions.clear();
    await closeBrowser();
  }

  private checkCapacity(): void {
    let open = 0;
    for (const s of this.sessions.values()) if (s.state !== 'closed') open++;
    if (open >= config.maxSessions) {
      log.warn(`session limit reached (${config.maxSessions}), refusing a new session`);
      throw new TooManySessionsError('The server has too many open Toledo sessions right now. Try again later.');
    }
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (s.state === 'closed') {
        this.sessions.delete(key);
      } else if (now - s.lastActivity > config.idleTimeoutMs) {
        log.info(`[${s.label}] idle for ${Math.round((now - s.lastActivity) / 60_000)} min`);
        this.sessions.delete(key);
        await s.close('idle timeout').catch(err => log.warn(`close failed: ${errMsg(err)}`));
      }
    }
  }
}

/** Map key of a thread session: bound to the MCP user too, and only a hash of the token. */
function threadKey(userKey: string, token: string): string {
  return `thread\0${userKey}\0${sha(token)}`;
}
