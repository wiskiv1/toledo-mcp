function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return n;
}

/**
 * MCP_AUTH_TOKENS="alice:longRandomToken,bob:otherToken"
 * Each token identifies one user; each user gets their own Toledo browser session.
 */
function parseTokens(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>(); // token -> user
  for (const pair of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const idx = pair.indexOf(':');
    if (idx <= 0) throw new Error('MCP_AUTH_TOKENS entries must look like "user:token"');
    const user = pair.slice(0, idx);
    const token = pair.slice(idx + 1);
    if (token.length < 24) throw new Error(`Token for "${user}" is too short (min 24 chars)`);
    map.set(token, user);
  }
  return map;
}

const port = int('PORT', 8787);

export const config = {
  port,
  host: process.env.HOST ?? '0.0.0.0',
  /** Public URL users open for the QR login page, e.g. https://toledo-mcp.example.com */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
  /** Optional Host-header allowlist (DNS-rebinding protection), comma separated. */
  allowedHosts: process.env.ALLOWED_HOSTS?.split(',').map(s => s.trim()).filter(Boolean),
  tokens: parseTokens(process.env.MCP_AUTH_TOKENS),
  /** Blackboard Ultra instance behind Toledo. */
  toledoBaseUrl: (process.env.TOLEDO_BASE_URL ?? 'https://ultra.edu.kuleuven.cloud').replace(/\/+$/, ''),
  headless: (process.env.HEADLESS ?? 'true') !== 'false',
  /** Close the Toledo session after this long without a tool call. */
  idleTimeoutMs: int('IDLE_TIMEOUT_MINUTES', 30) * 60_000,
  /** Ping Blackboard this often while authenticated so its session does not lapse. */
  keepaliveMs: int('KEEPALIVE_MINUTES', 5) * 60_000,
  /** Give up on a QR login attempt after this long. */
  loginTimeoutMs: int('LOGIN_TIMEOUT_MINUTES', 5) * 60_000,
  /** Tick "remember this device" on the IdP page (per KU Leuven FAQ it only changes the push type). */
  rememberDevice: process.env.REMEMBER_DEVICE === 'true',
  /** Expose toledo_debug_api_get (raw GET of any public API path). Development only. */
  debugTools: process.env.DEBUG_TOOLS === 'true',
};

if (config.tokens.size === 0) {
  throw new Error('MCP_AUTH_TOKENS is not set. Example: MCP_AUTH_TOKENS="me:$(openssl rand -hex 32)"');
}
