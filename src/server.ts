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

const sha = (s: string) => createHash('sha256').update(s).digest();
const tokenHashes = [...config.tokens].map(([token, user]) => ({ hash: sha(token), user }));

function userForToken(token: string): string | undefined {
  const h = sha(token);
  let match: string | undefined;
  for (const t of tokenHashes) if (timingSafeEqual(h, t.hash)) match = t.user; // no early exit
  return match;
}

function requireBearer(req: Request, res: Response, next: NextFunction) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  const user = m ? userForToken(m[1].trim()) : undefined;
  if (!user) {
    res.status(401).set('WWW-Authenticate', 'Bearer realm="toledo-mcp"').json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized' },
      id: null,
    });
    return;
  }
  res.locals.user = user;
  next();
}

// ----------------------------------------------------------------- MCP (stateless Streamable HTTP)
// The Toledo session is keyed by the authenticated user, not by the MCP
// connection, so each request gets a fresh, cheap McpServer + transport.

app.post('/mcp', requireBearer, async (req: Request, res: Response) => {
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
app.get('/mcp', requireBearer, methodNotAllowed);
app.delete('/mcp', requireBearer, methodNotAllowed);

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
  log.info(`users: ${[...new Set(config.tokens.values())].join(', ')}`);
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
