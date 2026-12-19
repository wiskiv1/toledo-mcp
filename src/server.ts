import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { log } from './log.js';
import { loginPage } from './loginPage.js';
import { buildMcpServer } from './mcp/tools.js';
import { SessionManager } from './toledo/manager.js';
import { errMsg } from './toledo/session.js';

const sessions = new SessionManager();
const app = createMcpExpressApp({ host: config.host, allowedHosts: config.allowedHosts });
app.disable('x-powered-by');

// ----------------------------------------------------------------- auth
// Every request is mapped to a user id; each user id gets its own isolated Toledo session.

const sha = (s: string) => createHash('sha256').update(s).digest();
const tokenHashes = [...config.tokens].map(([token, user]) => ({ hash: sha(token), user }));

function userForToken(token: string): string | undefined {
  const h = sha(token);
  let match: string | undefined;
  for (const t of tokenHashes) if (timingSafeEqual(h, t.hash)) match = t.user; // no early exit
  return match;
}

function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
}

function bearer(req: Request): string | undefined {
  return /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
}

/** Claim from a JWT that an upstream gateway already validated (signature not checked here). */
function jwtClaim(token: string, claim: string): string | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    const v = payload?.[claim];
    return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
  } catch {
    return undefined;
  }
}

function resolveUser(req: Request): string | undefined {
  if (config.proxySecret && (config.authMode === 'header' || config.authMode === 'jwt')) {
    const got = sha(header(req, config.proxySecretHeader) ?? '');
    if (!timingSafeEqual(got, sha(config.proxySecret))) return undefined;
  }
  switch (config.authMode) {
    case 'token': {
      const t = bearer(req);
      return t ? userForToken(t) : undefined;
    }
    case 'header':
      return header(req, config.authHeader);
    case 'jwt': {
      const t = bearer(req);
      return t ? jwtClaim(t, config.authJwtClaim) : undefined;
    }
    case 'none':
      return 'default';
  }
}

function requireUser(req: Request, res: Response, next: NextFunction) {
  const user = resolveUser(req);
  if (!user || user.length > 256) {
    const meta = config.oauthAuthorizationServers ? `, resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"` : '';
    res.status(401).set('WWW-Authenticate', `Bearer realm="toledo-mcp"${meta}`).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized' },
      id: null,
    });
    return;
  }
  res.locals.user = user;
  next();
}

// Optional OAuth protected-resource metadata (RFC 9728), for setups where the gateway does not serve it.
if (config.oauthAuthorizationServers) {
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: config.oauthResource ?? `${config.publicBaseUrl}/mcp`,
      authorization_servers: config.oauthAuthorizationServers,
      bearer_methods_supported: ['header'],
    });
  });
}

// ----------------------------------------------------------------- MCP (stateless Streamable HTTP)
// The Toledo session is keyed by the authenticated user, not by the MCP
// connection, so each request gets a fresh, cheap McpServer + transport.

app.post('/mcp', requireUser, async (req: Request, res: Response) => {
  const server = buildMcpServer(res.locals.user as string, sessions);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log.error(`MCP request failed: ${errMsg(err)}`);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
  }
});

const methodNotAllowed = (_req: Request, res: Response) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null });
};
app.get('/mcp', requireUser, methodNotAllowed);
app.delete('/mcp', requireUser, methodNotAllowed);

// ----------------------------------------------------------------- QR login page
// The unguessable login id in the URL is the only credential: it shows a QR
// that the user approves on their own phone, so leaking it cannot log anyone
// into the user's account; it is still rotated for every attempt.

function noStore(res: Response) {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
}

app.get('/login/:id', (req, res) => {
  noStore(res);
  const s = sessions.byLoginId(req.params.id);
  if (!s) {
    res.status(404).type('text/plain').send('This login link has expired. Ask the assistant for a new one.');
    return;
  }
  const nonce = randomBytes(16).toString('base64');
  res.set('Content-Security-Policy', `default-src 'none'; img-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`);
  res.type('html').send(loginPage(req.params.id, nonce));
});

app.get('/login/:id/status', (req, res) => {
  noStore(res);
  const s = sessions.byLoginId(req.params.id);
  if (!s) {
    res.status(404).json({ state: 'gone' });
    return;
  }
  res.json({
    state: s.state,
    qrVersion: s.qr?.version ?? 0,
    deepLink: s.state === 'awaiting_scan' ? s.qr?.deepLink : undefined,
    name: s.state === 'authenticated' ? s.user?.name : undefined,
    error: s.state === 'login_failed' ? s.lastError : undefined,
  });
});

app.get('/login/:id/qr.png', (req, res) => {
  noStore(res);
  const s = sessions.byLoginId(req.params.id);
  if (!s?.qr || s.state !== 'awaiting_scan') {
    res.status(404).end();
    return;
  }
  res.type('png').send(s.qr.png);
});

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// ----------------------------------------------------------------- lifecycle

const httpServer = app.listen(config.port, config.host, () => {
  log.info(`toledo-mcp listening on ${config.host}:${config.port} (public URL ${config.publicBaseUrl})`);
  log.info(`auth mode: ${config.authMode}${config.authMode === 'token' ? ` (users: ${[...new Set(config.tokens.values())].join(', ')})` : ''}`);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, closing sessions`);
  httpServer.close();
  await sessions.closeAll().catch(err => log.warn(`shutdown: ${errMsg(err)}`));
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
