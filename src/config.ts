function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return n;
}

/**
 * MCP_AUTH_TOKENS="alice:longRandomToken:r0123456,bob:otherToken"
 * Each token identifies one user; each user gets their own Toledo browser session.
 * The optional third field pins the user to one KU Leuven account (r/q/u-number):
 * a QR approved by any other account is rejected.
 */
function parseTokens(raw: string | undefined) {
  const tokens = new Map<string, string>(); // token -> user
  const pins = new Map<string, string>(); // user -> KU Leuven account
  for (const entry of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [user, token, account] = entry.split(':');
    if (!user || !token) throw new Error('MCP_AUTH_TOKENS entries must look like "user:token" or "user:token:account"');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(user)) throw new Error(`Invalid user name "${user}" (start with a letter or digit; then letters, digits, _ . -)`);
    if (token.length < 24) throw new Error(`Token for "${user}" is too short (min 24 chars)`);
    if (tokens.has(token)) throw new Error(`Token for "${user}" is used twice`);
    tokens.set(token, user);
    if (account) pins.set(user, account.toLowerCase());
  }
  return { tokens, pins };
}

const auth = parseTokens(process.env.MCP_AUTH_TOKENS);

/** ACCOUNT_PINS="userId:r0123456,other@example.com:q0001234" (optional, any auth mode). */
for (const entry of (process.env.ACCOUNT_PINS ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
  const i = entry.lastIndexOf(':');
  if (i <= 0) throw new Error('ACCOUNT_PINS entries must look like "user:account"');
  auth.pins.set(entry.slice(0, i), entry.slice(i + 1).toLowerCase());
}

export type AuthMode = 'token' | 'header' | 'jwt' | 'none';
const authMode = (process.env.AUTH_MODE ?? (auth.tokens.size ? 'token' : '')) as AuthMode;
if (!['token', 'header', 'jwt', 'none'].includes(authMode)) {
  throw new Error('Set AUTH_MODE to token, header, jwt or none (or set MCP_AUTH_TOKENS for token mode). See README "Authentication".');
}

export type SessionScope = 'user' | 'thread';
const sessionScope = (process.env.SESSION_SCOPE || 'user') as SessionScope;
if (!['user', 'thread'].includes(sessionScope)) {
  throw new Error('SESSION_SCOPE must be user or thread. See README "Session scope".');
}
if (authMode === 'token' && auth.tokens.size === 0) {
  throw new Error('AUTH_MODE=token needs MCP_AUTH_TOKENS. Example: MCP_AUTH_TOKENS="me:$(openssl rand -hex 32)"');
}

const list = (raw: string | undefined) => raw?.split(',').map(s => s.trim()).filter(Boolean);
const jwtIssuer = process.env.JWT_ISSUER || undefined;
const jwtAudience = list(process.env.JWT_AUDIENCE);
if (authMode === 'jwt' && (!jwtIssuer || !jwtAudience?.length)) {
  throw new Error(
    'AUTH_MODE=jwt needs JWT_ISSUER (e.g. https://auth.example.com/application/o/toledo-mcp/) and JWT_AUDIENCE (your OAuth client ID). See README "Authentication".',
  );
}

const port = int('PORT', 8787);

export const config = {
  port,
  host: process.env.HOST ?? '0.0.0.0',
  /** Public URL users open for the QR login page, e.g. https://toledo-mcp.example.com */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
  /** Optional Host-header allowlist (DNS-rebinding protection), comma separated. */
  allowedHosts: process.env.ALLOWED_HOSTS?.split(',').map(s => s.trim()).filter(Boolean),
  /**
   * How a request is mapped to a user (each user gets an isolated Toledo session):
   *  token  - static bearer tokens from MCP_AUTH_TOKENS
   *  header - a trusted header set by an authenticating proxy (AUTH_HEADER)
   *  jwt    - a claim (AUTH_JWT_CLAIM) of the bearer JWT; signature (JWKS), issuer, audience
   *           and expiry are verified here
   *  none   - single user, no authentication (local use only)
   */
  authMode,
  /**
   * What a Toledo session belongs to:
   *  user   - one session per authenticated user, shared by all their chats
   *  thread - login_start returns a session token that the agent passes with every tool call,
   *           so each chat has its own Toledo login (bound to the user too). Never saved to disk.
   */
  sessionScope,
  authHeader: (process.env.AUTH_HEADER ?? 'x-forwarded-user').toLowerCase(),
  authJwtClaim: process.env.AUTH_JWT_CLAIM ?? 'sub',
  /** jwt mode: required `iss` of tokens; also where the JWKS is discovered (OpenID configuration). */
  jwtIssuer,
  /** jwt mode: accepted `aud` values (the OAuth client ID), comma separated. */
  jwtAudience,
  /** jwt mode, optional: JWKS URL, if it should not be discovered from the issuer. */
  jwtJwksUrl: process.env.JWT_JWKS_URL || undefined,
  /** jwt mode, optional: accepted signing algorithms, e.g. RS256,ES256 (default: any asymmetric). */
  jwtAlgorithms: list(process.env.JWT_ALGORITHMS),
  /** Optional shared secret a trusted proxy must send in PROXY_SECRET_HEADER (header/jwt modes). */
  proxySecret: process.env.PROXY_SECRET || undefined,
  proxySecretHeader: (process.env.PROXY_SECRET_HEADER ?? 'x-proxy-secret').toLowerCase(),
  /** Optional: serve /.well-known/oauth-protected-resource pointing at these authorization servers. */
  oauthAuthorizationServers: process.env.OAUTH_AUTHORIZATION_SERVERS?.split(',').map(s => s.trim()).filter(Boolean),
  oauthResource: process.env.OAUTH_RESOURCE || undefined,
  tokens: auth.tokens,
  /** user -> KU Leuven account the user's Toledo session must belong to (optional). */
  accountPins: auth.pins,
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
  /** Most Toledo sessions (browser contexts) open at once; new logins are refused above it. */
  maxSessions: int('MAX_SESSIONS', 50),
  /** Expose debug_api_get (raw GET of any public API path). Development only. */
  debugTools: process.env.DEBUG_TOOLS === 'true',
  /**
   * Optional directory where logged-in cookie jars are saved, so a server restart does not
   * force a new QR scan (while the KU Leuven SSO session lives). Files hold live session
   * cookies: keep the directory private. Deleted on logout and idle timeout. Ignored with SESSION_SCOPE=thread.
   */
  persistDir: (sessionScope === 'user' && process.env.PERSIST_SESSIONS_DIR) || undefined,
};
