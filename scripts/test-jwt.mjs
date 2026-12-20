// End-to-end check of AUTH_MODE=jwt. Run after `npm run build`: node scripts/test-jwt.mjs
// Starts a fake OpenID issuer (discovery + JWKS), runs the server against it and sends good and bad tokens.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';

const ISSUER_PORT = 18788;
const MCP_PORT = 18787;
const issuer = `http://127.0.0.1:${ISSUER_PORT}/application/o/toledo-mcp/`;
const audience = 'test-client-id';

const good = await generateKeyPair('RS256');
const evil = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

const idp = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/application/o/toledo-mcp/.well-known/openid-configuration') {
    res.end(JSON.stringify({ issuer, jwks_uri: `http://127.0.0.1:${ISSUER_PORT}/application/o/toledo-mcp/jwks/` }));
  } else if (req.url === '/application/o/toledo-mcp/jwks/') {
    res.end(JSON.stringify({ keys: [jwk] }));
  } else {
    res.statusCode = 404;
    res.end('{}');
  }
});
await new Promise(r => idp.listen(ISSUER_PORT, '127.0.0.1', r));

const server = spawn(process.execPath, ['dist/server.js'], {
  env: {
    ...process.env,
    AUTH_MODE: 'jwt',
    JWT_ISSUER: issuer,
    JWT_AUDIENCE: audience,
    MCP_AUTH_TOKENS: '',
    PORT: String(MCP_PORT),
    HOST: '127.0.0.1',
    PERSIST_SESSIONS_DIR: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
server.stdout.on('data', d => (output += d));
server.stderr.on('data', d => (output += d));

async function waitForServer() {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${MCP_PORT}/healthz`)).ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`server did not start:\n${output}`);
}

const sign = (claims, { key = good.privateKey, kid = 'k1', iss = issuer, aud = audience, exp = '5m' } = {}) => {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid }).setIssuedAt().setIssuer(iss).setAudience(aud);
  if (exp) jwt.setExpirationTime(exp);
  return jwt.sign(key);
};

async function status(token) {
  const res = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  await res.text();
  return res.status;
}

try {
  await waitForServer();
  const [header] = (await sign({ sub: 'alice' })).split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ sub: 'mallory', iss: issuer, aud: audience, exp: 9999999999 })).toString('base64url');
  const cases = [
    ['valid token', await sign({ sub: 'alice' }), 200],
    ['no token', undefined, 401],
    ['garbage', 'not-a-jwt', 401],
    ['signed with another key', await sign({ sub: 'alice' }, { key: evil.privateKey }), 401],
    ['signed with another key, unknown kid', await sign({ sub: 'alice' }, { key: evil.privateKey, kid: 'k2' }), 401],
    ['payload changed after signing', `${header}.${forgedPayload}.${(await sign({ sub: 'alice' })).split('.')[2]}`, 401],
    ['unsigned (alg none)', new UnsecuredJWT({ sub: 'alice' }).setIssuer(issuer).setAudience(audience).setExpirationTime('5m').encode(), 401],
    ['wrong issuer', await sign({ sub: 'alice' }, { iss: 'https://evil.example.com/' }), 401],
    ['wrong audience', await sign({ sub: 'alice' }, { aud: 'other-client' }), 401],
    ['expired', await sign({ sub: 'alice' }, { exp: Math.floor(Date.now() / 1000) - 120 }), 401],
    ['no expiry', await sign({ sub: 'alice' }, { exp: null }), 401],
    ['no sub claim', await sign({}), 401],
  ];
  for (const [name, token, expected] of cases) assert.equal(await status(token), expected, name);
  console.log(`jwt: ${cases.length} cases passed`);
} catch (err) {
  console.error(output);
  throw err;
} finally {
  server.kill();
  idp.close();
}
