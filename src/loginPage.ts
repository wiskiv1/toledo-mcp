/** Self-contained login page: live QR + same-phone deep link, polls /status. */
export function loginPage(loginId: string, nonce: string): string {
  const id = encodeURIComponent(loginId);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Toledo login</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --accent: #1d8db0; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: Canvas; color: CanvasText; }
  main { max-width: 380px; padding: 24px; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 4px; }
  p { margin: 8px 0; }
  .muted { opacity: .7; font-size: .9rem; }
  .qr { background: #fff; padding: 16px; border-radius: 12px; display: inline-block; margin: 16px 0 8px; }
  .qr img { width: 264px; height: 264px; image-rendering: pixelated; display: block; }
  a.btn { display: inline-block; margin-top: 12px; padding: 12px 18px; border-radius: 10px; background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; }
  .ok { font-size: 3rem; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <h1>Log in to Toledo</h1>
  <p class="muted" id="sub">An AI assistant asked to browse your Toledo courses.</p>

  <section id="waiting">
    <div class="qr"><img id="qr" alt="QR code for KU Leuven Authenticator"></div>
    <p>Open the <b>KU Leuven Authenticator</b> app, tap the scan icon and scan this code.</p>
    <a class="btn" id="deeplink" href="#" hidden>On this phone? Open KU Leuven Authenticator</a>
    <p class="muted">The app will show this server's location and browser. Only approve if you started this login.</p>
  </section>

  <section id="starting" hidden><p>Preparing the QR code…</p></section>
  <section id="done" hidden><div class="ok">✓</div><p id="doneText">Logged in. You can close this page.</p></section>
  <section id="failed" hidden><p id="failText">This login attempt failed.</p><p class="muted">Ask the assistant to start a new login.</p></section>
</main>
<script nonce="${nonce}">
(() => {
  // Relative to /…/login/<id>, so the page also works behind a path-prefixing proxy.
  const base = '${id}';
  const $ = (i) => document.getElementById(i);
  let qrVersion = -1, stopped = false;
  function show(section) {
    for (const s of ['waiting', 'starting', 'done', 'failed']) $(s).hidden = s !== section;
  }
  async function tick() {
    if (stopped) return;
    try {
      const r = await fetch(base + '/status', { cache: 'no-store' });
      const st = await r.json();
      if (st.state === 'awaiting_scan') {
        show('waiting');
        if (st.qrVersion !== qrVersion) { qrVersion = st.qrVersion; $('qr').src = base + '/qr.png?v=' + qrVersion; }
        if (st.deepLink && /^https:\\/\\//.test(st.deepLink)) { $('deeplink').href = st.deepLink; $('deeplink').hidden = false; }
      } else if (st.state === 'starting') {
        show('starting');
      } else if (st.state === 'authenticated') {
        show('done');
        $('doneText').textContent = (st.name ? 'Logged in as ' + st.name + '. ' : 'Logged in. ') + 'You can close this page and go back to the assistant.';
        stopped = true;
      } else {
        show('failed');
        $('failText').textContent = st.state === 'gone' ? 'This login link has expired.' : 'This login attempt failed' + (st.error ? ': ' + st.error : '.');
        stopped = true;
      }
    } catch (e) { /* network blip; retry */ }
    if (!stopped) setTimeout(tick, 2000);
  }
  tick();
})();
</script>
</body>
</html>`;
}
