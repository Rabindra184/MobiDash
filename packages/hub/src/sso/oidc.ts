import { createHash, randomBytes } from 'crypto';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';

export type SsoErrorCode =
  | 'bad_signature'
  | 'bad_issuer'
  | 'bad_tenant'
  | 'bad_audience'
  | 'bad_nonce'
  | 'expired'
  | 'missing_oid'
  | 'exchange_failed';

/** A sign-in refusal. The message is the code only: never a token, code or response body. */
export class SsoError extends Error {
  constructor(readonly code: SsoErrorCode) {
    super(code);
    this.name = 'SsoError';
  }
}

export interface IdClaims {
  oid: string;
  tid: string;
  email?: string;
  name?: string;
  roles: string[];
}

/** The real authority; `authorityBase` exists so tests can point the calls at a fake. */
export const ENTRA_AUTHORITY = 'https://login.microsoftonline.com';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tenant goes into URLs and the issuer, so it must be a GUID: never `common`, `..` or a path. */
export function tenantGuid(tenantId: string): string {
  if (typeof tenantId !== 'string' || !GUID.test(tenantId)) throw new SsoError('bad_tenant');
  return tenantId;
}

export function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizeUrl(a: {
  tenantId: string;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
  loginHint?: string;
  authorityBase?: string;
}): string {
  const u = new URL(
    `${a.authorityBase ?? ENTRA_AUTHORITY}/${tenantGuid(a.tenantId)}/oauth2/v2.0/authorize`,
  );
  u.searchParams.set('client_id', a.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('redirect_uri', a.redirectUri);
  u.searchParams.set('scope', 'openid profile email');
  u.searchParams.set('state', a.state);
  u.searchParams.set('nonce', a.nonce);
  u.searchParams.set('code_challenge', a.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (a.loginHint) u.searchParams.set('login_hint', a.loginHint);
  return u.toString();
}

const EXCHANGE_TIMEOUT_MS = 10_000;

export async function exchangeCode(a: {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  verifier: string;
  fetchFn?: typeof fetch;
  authorityBase?: string;
  /** Tests shorten it; a token endpoint that never answers must not hold a callback open. */
  timeoutMs?: number;
}): Promise<{ idToken: string }> {
  const url = `${a.authorityBase ?? ENTRA_AUTHORITY}/${tenantGuid(a.tenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: a.clientId,
    client_secret: a.clientSecret,
    code: a.code,
    redirect_uri: a.redirectUri,
    code_verifier: a.verifier,
    scope: 'openid profile email',
  });
  let res: Response;
  try {
    res = await (a.fetchFn ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(a.timeoutMs ?? EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new SsoError('exchange_failed');
  }
  // The error body can echo the code or client details, so it is never read into a message.
  if (!res.ok) throw new SsoError('exchange_failed');
  const json = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!json || typeof json.id_token !== 'string' || !json.id_token) {
    throw new SsoError('exchange_failed');
  }
  return { idToken: json.id_token };
}

/** The tenant's signing keys. Issuer and key URL come from the tenant GUID, not from discovery. */
export function remoteJwks(tenantId: string, authorityBase = ENTRA_AUTHORITY): JWTVerifyGetKey {
  return createRemoteJWKSet(
    new URL(`${authorityBase}/${tenantGuid(tenantId)}/discovery/v2.0/keys`),
  );
}

export async function verifyIdToken(a: {
  idToken: string;
  tenantId: string;
  clientId: string;
  nonce: string;
  jwks: JWTVerifyGetKey;
  now?: Date;
}): Promise<IdClaims> {
  const tenantId = tenantGuid(a.tenantId);
  const now = a.now ?? new Date();
  let payload;
  try {
    ({ payload } = await jwtVerify(a.idToken, a.jwks, {
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      audience: a.clientId,
      algorithms: ['RS256'],
      clockTolerance: '60s',
      currentDate: now,
      // jose does not require these unless asked: a token without an expiry must not verify.
      requiredClaims: ['exp', 'iat'],
    }));
  } catch (e) {
    if (e instanceof errors.JWTExpired) throw new SsoError('expired');
    if (e instanceof errors.JWTClaimValidationFailed) {
      if (e.claim === 'iss') throw new SsoError('bad_issuer');
      if (e.claim === 'aud') throw new SsoError('bad_audience');
      if (e.claim === 'exp') throw new SsoError('expired');
    }
    // Bad signature, unknown key, malformed token, wrong algorithm: all one answer.
    throw new SsoError('bad_signature');
  }
  // A token from another tenant can carry our issuer only if the claim lies; check it anyway.
  // jose's clock tolerance covers exp and nbf only; a future-dated iat is refused here.
  if (payload.iat! > now.getTime() / 1000 + 60) throw new SsoError('bad_signature');
  if (payload.tid !== tenantId) throw new SsoError('bad_tenant');
  if (payload.nonce !== a.nonce) throw new SsoError('bad_nonce');
  if (typeof payload.oid !== 'string' || !payload.oid) throw new SsoError('missing_oid');
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const roles = Array.isArray(payload.roles)
    ? (payload.roles as unknown[]).filter((r): r is string => typeof r === 'string')
    : [];
  return {
    oid: payload.oid,
    tid: payload.tid,
    // Neither claim is verified by Entra: downstream must key identity on (tid, oid), never email.
    email: str(payload.email) ?? str(payload.preferred_username),
    name: str(payload.name),
    roles,
  };
}
