import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet } from 'jose';
import { IdpHttpError, idpJson, idpUrlProblem } from './guardedHttp';
import { SsoError, type IdClaims } from './oidc';

/**
 * Sign-in with any OpenID Connect provider by its issuer (ADR-0054): Okta, Ping, Auth0, Keycloak
 * and the like. The flow is ADR-0044's (authorization code with PKCE, a nonce, a state bound to the
 * browser); what Entra fixed by its tenant GUID comes from the issuer's discovery document, read
 * once when the settings are saved, and every request to the provider goes through
 * `guardedHttp.ts`.
 */

/** Asymmetric algorithms only: never `none`, never an HMAC that the client secret could sign. */
export const ALLOWED_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
];

export interface Discovered {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

/**
 * Reads `<issuer>/.well-known/openid-configuration` once. Kept only when it names this issuer
 * exactly (a trailing slash counts) and its endpoints are acceptable addresses.
 */
export async function discover(issuer: string, allowPrivate: boolean): Promise<Discovered> {
  if (idpUrlProblem(issuer, allowPrivate, true)) throw new SsoError('bad_issuer');
  const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  let doc: any;
  try {
    doc = await idpJson({ url, method: 'GET', allowPrivate });
  } catch {
    throw new SsoError('exchange_failed');
  }
  if (!doc || typeof doc !== 'object' || doc.issuer !== issuer) throw new SsoError('bad_issuer');
  const out = {
    issuer,
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    jwksUri: doc.jwks_uri,
  };
  for (const u of [out.authorizationEndpoint, out.tokenEndpoint, out.jwksUri]) {
    if (idpUrlProblem(u, allowPrivate)) throw new SsoError('bad_issuer');
  }
  return out as Discovered;
}

export function genericAuthorizeUrl(a: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
  loginHint?: string;
}): string {
  const u = new URL(a.authorizationEndpoint);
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

export async function genericExchangeCode(a: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  verifier: string;
  allowPrivate: boolean;
}): Promise<{ idToken: string }> {
  const grant = {
    grant_type: 'authorization_code',
    code: a.code,
    redirect_uri: a.redirectUri,
    code_verifier: a.verifier,
  };
  const call = (basic: boolean) =>
    idpJson({
      url: a.tokenEndpoint,
      method: 'POST',
      allowPrivate: a.allowPrivate,
      // client_secret_basic first: the one method RFC 6749 (2.3.1) obliges every server to accept,
      // and Okta's and Ping's default; the id and secret are form-encoded before base64.
      ...(basic
        ? {
            authorization: `Basic ${Buffer.from(
              `${encodeURIComponent(a.clientId)}:${encodeURIComponent(a.clientSecret)}`,
            ).toString('base64')}`,
            form: new URLSearchParams(grant),
          }
        : {
            form: new URLSearchParams({
              ...grant,
              client_id: a.clientId,
              client_secret: a.clientSecret,
            }),
          }),
    });
  let json: any;
  try {
    try {
      json = await call(true);
    } catch (err) {
      // A registration set to client_secret_post alone (Auth0's default for web apps) refuses
      // Basic with 400 or 401 `invalid_client` before it looks at the code, so the code is still
      // good for one more try the way it expects.
      if (
        !(err instanceof IdpHttpError && err.code === 'http' && [400, 401].includes(err.status!))
      ) {
        throw err;
      }
      json = await call(false);
    }
  } catch {
    throw new SsoError('exchange_failed');
  }
  if (!json || typeof json.id_token !== 'string' || !json.id_token) {
    throw new SsoError('exchange_failed');
  }
  return { idToken: json.id_token };
}

const KEYS_TTL_MS = 10 * 60_000;
/** A token naming a key we do not hold refetches the set, at most this often per provider. */
const KEYS_REFETCH_MIN_MS = 60_000;

/**
 * Each provider's signing keys, fetched by the Hub through the guard (never by `jose` itself)
 * and cached; an unknown key id refetches them once, no more than once a minute.
 */
export class IdpKeySets {
  private readonly sets = new Map<string, { at: number; keys: JSONWebKeySet }>();
  /** When each provider's keys were last refetched for an unknown key id. */
  private readonly forcedAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  async get(jwksUri: string, allowPrivate: boolean, fresh = false): Promise<JSONWebKeySet> {
    const hit = this.sets.get(jwksUri);
    const now = this.now();
    if (hit) {
      if (!fresh && now - hit.at < KEYS_TTL_MS) return hit.keys;
      // Only forced refetches are limited, so a rotation right after a sign-in is still seen,
      // while tokens naming made-up key ids cost the provider one request a minute at most.
      if (fresh && now - (this.forcedAt.get(jwksUri) ?? -Infinity) < KEYS_REFETCH_MIN_MS) {
        return hit.keys;
      }
    }
    if (fresh) this.forcedAt.set(jwksUri, now);
    let doc: any;
    try {
      doc = await idpJson({ url: jwksUri, method: 'GET', allowPrivate });
    } catch (err) {
      if (hit) return hit.keys; // a blip keeps the keys we had
      throw err instanceof IdpHttpError ? new SsoError('exchange_failed') : err;
    }
    if (!doc || !Array.isArray(doc.keys)) throw new SsoError('bad_signature');
    const keys = { keys: doc.keys } as JSONWebKeySet;
    if (this.sets.size > 1000) {
      this.sets.clear();
      this.forcedAt.clear();
    }
    this.sets.set(jwksUri, { at: this.now(), keys });
    return keys;
  }
}

/**
 * Verifies an ID token from a generic provider: signature by one of the issuer's keys with an
 * allowed algorithm, `iss` exactly the issuer, `aud` holding the client id (and `azp` it when
 * there are several audiences), `exp`, `iat` (not in the future), `nonce`, and a `sub`. Roles come
 * only from `rolesClaim`, a string or a list of strings.
 */
export async function verifyGenericIdToken(a: {
  idToken: string;
  issuer: string;
  clientId: string;
  nonce: string;
  rolesClaim: string;
  keys: (fresh: boolean) => Promise<JSONWebKeySet>;
  now?: Date;
}): Promise<IdClaims> {
  const now = a.now ?? new Date();
  const attempt = async (fresh: boolean) =>
    jwtVerify(a.idToken, createLocalJWKSet(await a.keys(fresh)), {
      issuer: a.issuer,
      audience: a.clientId,
      algorithms: ALLOWED_ALGORITHMS,
      clockTolerance: '60s',
      currentDate: now,
      requiredClaims: ['exp', 'iat', 'sub'],
    });
  let payload: Record<string, unknown>;
  try {
    try {
      ({ payload } = await attempt(false));
    } catch (e) {
      // The provider may have rotated its keys since we fetched them.
      if (!(e instanceof errors.JWKSNoMatchingKey)) throw e;
      ({ payload } = await attempt(true));
    }
  } catch (e) {
    if (e instanceof SsoError) throw e;
    if (e instanceof errors.JWTExpired) throw new SsoError('expired');
    if (e instanceof errors.JWTClaimValidationFailed) {
      if (e.claim === 'iss') throw new SsoError('bad_issuer');
      if (e.claim === 'aud') throw new SsoError('bad_audience');
      if (e.claim === 'exp') throw new SsoError('expired');
    }
    throw new SsoError('bad_signature');
  }
  if ((payload.iat as number) > now.getTime() / 1000 + 60) throw new SsoError('bad_signature');
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== a.clientId) {
    throw new SsoError('bad_audience');
  }
  if (payload.nonce !== a.nonce) throw new SsoError('bad_nonce');
  const sub = payload.sub;
  if (typeof sub !== 'string' || !sub || sub.length > 255) throw new SsoError('missing_oid');
  const raw = payload[a.rolesClaim];
  const roles = (typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []).filter(
    (r): r is string => typeof r === 'string',
  );
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    oid: sub,
    tid: a.issuer,
    // Never trusted to find a person: identity is (issuer, sub).
    email: str(payload.email) ?? str(payload.preferred_username),
    name: str(payload.name),
    roles,
  };
}
