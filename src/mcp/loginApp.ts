import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * MCP App (io.modelcontextprotocol/ui) that shows the Toledo QR login inside the chat of hosts
 * that support MCP Apps (claude.ai, ChatGPT, ...). Hosts without support ignore it and use the
 * link + QR image in the tool result instead.
 *
 * The view runs in the host's sandboxed iframe with no network access: it talks to this server
 * only through the host (tools/call), so it needs no CSP domains.
 */
export const LOGIN_APP_URI = 'ui://toledo/login.html';

let cached: string | undefined;

/** The ext-apps browser bundle as a classic inline script that defines `McpApps` (no imports needed). */
function appBundle(): string {
  const require = createRequire(import.meta.url);
  const file = require.resolve('@modelcontextprotocol/ext-apps/app-with-deps');
  const src = readFileSync(file, 'utf8');
  const m = /export\s*\{([^}]*)\};?\s*$/.exec(src);
  if (!m) throw new Error('unexpected ext-apps bundle format');
  const pairs = m[1]
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      const [local, exported] = s.split(/\s+as\s+/);
      return `${JSON.stringify(exported ?? local)}: ${local}`;
    });
  // Wrap in a function scope so the bundle's top-level names do not leak.
  return `window.McpApps = (() => {\n${src.slice(0, m.index)}\nreturn { ${pairs.join(', ')} };\n})();`;
}

export function loginAppHtml(): string {
  if (cached) return cached;
  cached = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Toledo login</title>
<style>
  :root { color-scheme: light dark; --fg: #1d2733; --muted: #5d6b7a; --accent: #1d8db0; --card: #ffffff; --border: #d8dee5; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e8edf2; --muted: #9aa8b6; --card: #1f252c; --border: #36404a; } }
  html[data-theme="dark"] { --fg: #e8edf2; --muted: #9aa8b6; --card: #1f252c; --border: #36404a; }
  html[data-theme="light"] { --fg: #1d2733; --muted: #5d6b7a; --card: #ffffff; --border: #d8dee5; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: transparent; }
  main { max-width: 420px; margin: 0 auto; padding: 16px; text-align: center; }
  h1 { font-size: 17px; margin: 0 0 4px; }
  p { margin: 6px 0; }
  .muted { color: var(--muted); font-size: 13px; }
  .qr { display: inline-block; background: #fff; padding: 10px; border-radius: 10px; border: 1px solid var(--border); margin: 10px 0; }
  .qr img { display: block; width: 220px; height: 220px; image-rendering: pixelated; }
  button { font: inherit; border: 0; border-radius: 8px; padding: 10px 16px; margin: 4px; cursor: pointer; background: var(--accent); color: #fff; }
  button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
  .ok { font-size: 40px; color: #2e9d5b; line-height: 1; margin: 8px 0; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <section id="loading"><p class="muted">Preparing the Toledo login…</p></section>

  <section id="waiting" hidden>
    <h1>Log in to Toledo</h1>
    <p>Scan this code with the <b>KU Leuven Authenticator</b> app.</p>
    <div class="qr"><img id="qr" alt="Toledo login QR code"></div>
    <div><button id="deep">On this phone? Open KU Leuven Authenticator</button></div>
    <p class="muted">The approval prompt shows the server's location; that is expected. Never type a password or code anywhere for this.</p>
    <p class="muted" id="fallback" hidden>Code not showing? <a href="#" id="page">Open the login page</a></p>
  </section>

  <section id="done" hidden>
    <div class="ok">✓</div>
    <h1 id="doneText">Logged in to Toledo</h1>
    <p class="muted" id="doneHint">Your assistant can now browse your courses.</p>
    <button id="continue" class="secondary" hidden>Continue in the chat</button>
  </section>

  <section id="failed" hidden>
    <h1>Login not completed</h1>
    <p id="failText" class="muted">This login attempt ended.</p>
    <button id="retry">Start a new login</button>
  </section>
</main>
<script>${appBundle()}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const show = (id) => { for (const s of ['loading', 'waiting', 'done', 'failed']) $(s).hidden = s !== id; };
  const app = new McpApps.App({ name: 'toledo-login', version: '1.0.0' }, {});
  // session: thread-mode token from login_start's result; login_qr and retries must send it.
  let qrVersion = -1, deepLink, loginUrl, session, timer, finished = false;

  function applyTheme(ctx) {
    if (ctx && ctx.theme) document.documentElement.dataset.theme = ctx.theme;
  }

  function render(st) {
    if (!st) return;
    if (st.session) session = st.session;
    if (st.loginUrl) { loginUrl = st.loginUrl; $('fallback').hidden = false; }
    if (st.state === 'authenticated') return finish(st.name);
    if (st.state === 'awaiting_scan' || st.state === 'starting') {
      if (st.qrPng && st.qrVersion !== qrVersion) {
        qrVersion = st.qrVersion;
        $('qr').src = 'data:image/png;base64,' + st.qrPng;
      }
      deepLink = st.deepLink;
      $('deep').hidden = !deepLink;
      show(st.qrPng || qrVersion >= 0 ? 'waiting' : 'loading');
      return;
    }
    if (st.state === 'login_failed' || st.state === 'expired' || st.state === 'closed' || st.state === 'idle') {
      stop();
      $('failText').textContent = st.error || 'This login attempt ended or timed out.';
      show('failed');
    }
  }

  async function poll() {
    try {
      const args = { known_version: qrVersion };
      if (session) args.session = session;
      const res = await app.callServerTool({ name: 'login_qr', arguments: args });
      render(res.structuredContent);
    } catch (e) { console.warn('toledo-login: refresh failed', e && e.message); }
  }

  function start() { if (finished) return; stop(); timer = setInterval(poll, 2000); poll(); }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }

  async function finish(name) {
    if (finished) return;
    finished = true;
    stop();
    $('doneText').textContent = name ? 'Logged in as ' + name : 'Logged in to Toledo';
    show('done');
    const caps = app.getHostCapabilities() || {};
    if (caps.updateModelContext) {
      app.updateModelContext({ content: [{ type: 'text', text: 'The user completed the Toledo QR login' + (name ? ' as ' + name : '') + '. Toledo tools are ready.' }] }).catch(() => {});
    }
    if (caps.message) $('continue').hidden = false;
  }

  $('deep').onclick = () => { if (deepLink) app.openLink({ url: deepLink }).catch(() => {}); };
  $('page').onclick = (e) => { e.preventDefault(); if (loginUrl) app.openLink({ url: loginUrl }).catch(() => {}); };
  $('continue').onclick = () => {
    $('continue').hidden = true;
    app.sendMessage({ role: 'user', content: [{ type: 'text', text: "I'm logged in to Toledo." }] }).catch(() => {});
  };
  $('retry').onclick = async () => {
    finished = false; qrVersion = -1; show('loading');
    try {
      const res = await app.callServerTool({ name: 'login_start', arguments: session ? { session } : {} });
      if (res && res.isError) {
        const t = (res.content || []).find((c) => c.type === 'text');
        $('failText').textContent = (t && t.text) || 'Could not start a new login. Ask the assistant to start one.';
        show('failed');
        return;
      }
      render(res && res.structuredContent);
    } catch (e) {}
    start();
  };

  app.ontoolresult = (params) => render(params && params.structuredContent);
  app.onhostcontextchanged = (ctx) => applyTheme(ctx);

  app.connect().then(() => { applyTheme(app.getHostContext()); start(); }).catch(() => { start(); });
})();
</script>
</body>
</html>`;
  return cached;
}
