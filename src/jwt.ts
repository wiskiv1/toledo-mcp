import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { config } from './config.js';
import { log } from './log.js';

/**
 * Verifies bearer JWTs from the OAuth authorization server (e.g. authentik) ourselves, so a
 * made-up token is rejected even if something other than the gateway can reach the server.
 * Checks: signature against the issuer's published keys (JWKS), issuer, audience, expiry.
 */

let jwks: JWTVerifyGetKey | undefined;
let jwksPending: Promise<JWTVerifyGetKey> | undefined;

/** JWKS URL from JWT_JWKS_URL, or from the issuer's OpenID discovery document. */
async function discoverJwksUrl(): Promise<URL> {
  if (config.jwtJwksUrl) return new URL(config.jwtJwksUrl);
  const url = `${config.jwtIssuer!.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`OpenID discovery ${url} returned HTTP ${res.status}`);
  const doc = (await res.json()) as { issuer?: string; jwks_uri?: string };
  if (doc.issuer !== config.jwtIssuer) {
    throw new Error(`OpenID discovery issuer "${doc.issuer}" does not match JWT_ISSUER "${config.jwtIssuer}"`);
  }
  if (!doc.jwks_uri) throw new Error(`OpenID discovery ${url} has no jwks_uri`);
  return new URL(doc.jwks_uri);
}

/** The key set, fetched once and cached; jose refetches it when a token names an unknown key. */
async function keySet(): Promise<JWTVerifyGetKey> {
  if (jwks) return jwks;
  jwksPending ??= discoverJwksUrl()
    .then(url => {
      log.info(`jwt: verifying tokens with keys from ${url}`);
      jwks = createRemoteJWKSet(url, { timeoutDuration: 10_000, cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
      return jwks;
    })
    .finally(() => {
      jwksPending = undefined; // on failure, try again on the next request
    });
  return jwksPending;
}

/** Fetch the keys at startup, so a misconfiguration shows up in the log right away. */
export function warmUpJwks(): void {
  keySet().catch(err => log.error(`jwt: cannot load signing keys: ${err instanceof Error ? err.message : err}`));
}

/** The user id (claim AUTH_JWT_CLAIM) of a valid token, or undefined if the token is not valid. */
export async function verifiedJwtUser(token: string): Promise<string | undefined> {
  try {
    const { payload } = await jwtVerify(token, await keySet(), {
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      algorithms: config.jwtAlgorithms,
      requiredClaims: ['exp'],
      clockTolerance: 30,
    });
    const v = payload[config.authJwtClaim];
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    log.warn(`jwt: valid token without a "${config.authJwtClaim}" claim`);
    return undefined;
  } catch (err) {
    if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)) {
      log.warn(`jwt: rejected token: ${err.code}${err.message ? ` (${err.message})` : ''}`);
    } else {
      log.error(`jwt: cannot verify token: ${err instanceof Error ? err.message : err}`);
    }
    return undefined;
  }
}
