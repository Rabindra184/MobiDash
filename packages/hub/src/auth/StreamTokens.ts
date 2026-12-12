import { createHmac, randomBytes } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import type { Principal, StreamGrant } from './principal';
import { safeEqual, sha256Hex } from './secrets';

const log = createLogger('StreamTokens');

/** Signed stream tokens, ADR-0015: `xst1.<payload>.<signature>`. */
export const STREAM_TOKEN_PREFIX = 'xst1.';
/** How long an own token may be used to open a viewer. */
export const OWN_TOKEN_TTL_MS = 60_000;
export const SHARE_TTL_DEFAULT_MS = 60 * 60_000;
export const SHARE_TTL_MIN_MS = 60_000;
export const SHARE_TTL_MAX_MS = 24 * 60 * 60_000;
export const MIN_SECRET_LENGTH = 32;
/** Far longer than any token this Hub makes; anything bigger is refused before it is parsed. */
const MAX_TOKEN_LENGTH = 2048;
/** A token issued this far in the future is refused (clock skew between Hubs, at most). */
const MAX_FUTURE_SKEW_MS = 60_000;

/**
 * What a token stands on, re-resolved on every use: an API key, a browser session, the user, the
 * bootstrap key, or open dev mode.
 */
export type MintedVia =
  | { kind: 'key'; keyId: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'user' }
  | { kind: 'bootstrap' }
  | { kind: 'open' }
  /** An agent's OAuth grant (ADR-0045): revoking it, or its user leaving, refuses the token. */
  | { kind: 'grant'; grantId: string };

export interface StreamTokenClaims {
  kid: string;
  org: string;
  act: { t: Principal['actor']['type']; id: string };
  /** `k:<keyId>`, `s:<sessionId>`, `g:<grantId>`, `u`, `b` or `o`. */
  via: string;
  tgt: StreamGrant['target'];
  dev?: string;
  udid?: string;
  use: StreamGrant['use'];
  iat: number;
  exp: number;
  jti: string;
}

/** The path a token is presented on, read from the request (see `credentials.ts`). */
export interface StreamTarget {
  target: StreamGrant['target'];
  /** The udid in the path. */
  id: string;
}

/** WebDriver tokens (ADR-0030): `xwd1.<payload>.<signature>`, for `/wd/hub` only. */
export const WEBDRIVER_TOKEN_PREFIX = 'xwd1.';
/** At most a day, and never past the credential that minted it. */
export const WEBDRIVER_TOKEN_TTL_MS = 24 * 60 * 60_000;

export interface WebDriverTokenClaims {
  kid: string;
  org: string;
  act: { t: Principal['actor']['type']; id: string };
  via: string;
  aud: 'webdriver';
  iat: number;
  exp: number;
  jti: string;
}

export function encodeVia(v: MintedVia): string {
  switch (v.kind) {
    case 'key':
      return `k:${v.keyId}`;
    case 'session':
      return `s:${v.sessionId}`;
    case 'user':
      return 'u';
    case 'bootstrap':
      return 'b';
    case 'open':
      return 'o';
    case 'grant':
      return `g:${v.grantId}`;
  }
}

export function decodeVia(s: string): MintedVia | null {
  if (s.startsWith('k:') && s.length > 2) return { kind: 'key', keyId: s.slice(2) };
  if (s.startsWith('s:') && s.length > 2) return { kind: 'session', sessionId: s.slice(2) };
  if (s.startsWith('g:') && s.length > 2) return { kind: 'grant', grantId: s.slice(2) };
  if (s === 'u') return { kind: 'user' };
  if (s === 'b') return { kind: 'bootstrap' };
  if (s === 'o') return { kind: 'open' };
  return null;
}

interface SigningKey {
  kid: string;
  secret: Buffer;
}

const kidOf = (secret: string) => sha256Hex(secret).slice(0, 8);

/**
 * Parses `XENON_STREAM_TOKEN_SECRET`: one secret or several separated by commas, each at least
 * `MIN_SECRET_LENGTH` characters; the first signs. Throws on a short secret (the Hub refuses to
 * start). Unset or empty → null (the caller makes a random one).
 */
export function parseStreamTokenSecrets(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const secrets = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of secrets) {
    if (s.length < MIN_SECRET_LENGTH) {
      // Never the secret itself, not even its length beyond the rule.
      throw new Error(
        `XENON_STREAM_TOKEN_SECRET: every secret must be at least ${MIN_SECRET_LENGTH} characters`,
      );
    }
  }
  return secrets;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Signs and checks stream tokens. Pure: it knows the signing keys and the clock, nothing about
 * whether the minter is still allowed (the resolver re-checks that on every use).
 */
export class StreamTokens {
  private readonly keys: SigningKey[];
  /** Own tokens already used to open a viewer: jti → exp. */
  private readonly used = new Map<string, number>();
  /** True when no secret was configured and this process made one up. */
  readonly ephemeral: boolean;

  constructor(
    secrets: string[] | null,
    private readonly now: () => number = Date.now,
  ) {
    if (secrets && secrets.length > 0) {
      this.keys = secrets.map((s) => ({ kid: kidOf(s), secret: Buffer.from(s) }));
      this.ephemeral = false;
    } else {
      const s = randomBytes(32).toString('base64url');
      this.keys = [{ kid: kidOf(s), secret: Buffer.from(s) }];
      this.ephemeral = true;
      log.info(
        'XENON_STREAM_TOKEN_SECRET is not set: stream tokens are signed with a random key, so ' +
          'share links stop working when the Hub restarts.',
      );
    }
  }

  /** Mints a token for `grant`, standing on `via`, for `principal`'s organisation and actor. */
  mint(
    principal: Pick<Principal, 'orgId' | 'actor'>,
    via: MintedVia,
    grant: Omit<StreamGrant, 'expiresAt'>,
    ttlMs: number,
  ): { token: string; claims: StreamTokenClaims } {
    const key = this.keys[0];
    const iat = this.now();
    const claims: StreamTokenClaims = {
      kid: key.kid,
      org: principal.orgId,
      act: { t: principal.actor.type, id: principal.actor.id },
      via: encodeVia(via),
      tgt: grant.target,
      ...(grant.deviceId ? { dev: grant.deviceId } : {}),
      ...(grant.udid ? { udid: grant.udid } : {}),
      use: grant.use,
      iat,
      exp: iat + ttlMs,
      jti: randomBytes(16).toString('base64url'),
    };
    const body = STREAM_TOKEN_PREFIX + b64(JSON.stringify(claims));
    return { token: `${body}.${this.sign(key, body)}`, claims };
  }

  /**
   * The token's claims when it is well formed, signed by one of our keys, issued for `target`
   * and, unless `ignoreExpiry`, not expired; else null. Never throws, never logs the token.
   */
  verify(
    token: string,
    target: StreamTarget,
    opts: { ignoreExpiry?: boolean } = {},
  ): StreamTokenClaims | null {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
    if (!token.startsWith(STREAM_TOKEN_PREFIX)) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= STREAM_TOKEN_PREFIX.length) return null;
    const body = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    let claims: StreamTokenClaims;
    try {
      claims = JSON.parse(
        Buffer.from(body.slice(STREAM_TOKEN_PREFIX.length), 'base64url').toString('utf8'),
      );
    } catch {
      return null;
    }
    if (!claims || typeof claims !== 'object') return null;
    const key = this.keys.find((k) => k.kid === claims.kid);
    if (!key || !safeEqual(signature, this.sign(key, body))) return null;
    // Signed by us, so the shape is ours; still check what decisions rest on.
    if (typeof claims.org !== 'string' || typeof claims.act?.id !== 'string') return null;
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return null;
    if (claims.use !== 'own' && claims.use !== 'share') return null;
    if (!decodeVia(claims.via)) return null;
    const now = this.now();
    if (claims.iat > now + MAX_FUTURE_SKEW_MS) return null;
    if (!opts.ignoreExpiry && now >= claims.exp) return null;
    if (claims.tgt !== target.target) return null;
    if (typeof claims.udid !== 'string' || claims.udid !== target.id) return null;
    if (typeof claims.dev !== 'string') return null;
    return claims;
  }

  /**
   * Records the first use of an own token (by `jti`); false when it was used before. An own token
   * stands in a URL that may reach logs and history, so it opens one viewer only; share links are
   * meant to be opened again. Entries live until the token can no longer verify (its `exp`), so the
   * map stays bounded by what was minted in the last minute. In memory: one Hub process.
   */
  consumeOnce(claims: Pick<StreamTokenClaims, 'jti' | 'exp'>): boolean {
    const now = this.now();
    for (const [jti, exp] of this.used) if (exp <= now) this.used.delete(jti);
    if (this.used.has(claims.jti)) return false;
    this.used.set(claims.jti, claims.exp);
    return true;
  }

  /**
   * Mints a WebDriver token (ADR-0030): the credential of the `remoteServerUrl` an agent's
   * `xenon_session_capabilities` answers, since appium-mcp sends nothing but the URL's user info
   * after it creates a session. It works on `/wd/hub` only, as the minter's actor, and stands on
   * `via` like a stream token, so revoking what minted it refuses it at once.
   */
  mintWebDriver(
    principal: Pick<Principal, 'orgId' | 'actor'>,
    via: MintedVia,
    ttlMs: number,
  ): { token: string; claims: WebDriverTokenClaims } {
    const key = this.keys[0];
    const iat = this.now();
    const claims: WebDriverTokenClaims = {
      kid: key.kid,
      org: principal.orgId,
      act: { t: principal.actor.type, id: principal.actor.id },
      via: encodeVia(via),
      aud: 'webdriver',
      iat,
      exp: iat + ttlMs,
      jti: randomBytes(16).toString('base64url'),
    };
    const body = WEBDRIVER_TOKEN_PREFIX + b64(JSON.stringify(claims));
    return { token: `${body}.${this.sign(key, body)}`, claims };
  }

  /** A WebDriver token's claims when it is ours, well formed and not expired; else null. */
  verifyWebDriver(token: string): WebDriverTokenClaims | null {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
    if (!token.startsWith(WEBDRIVER_TOKEN_PREFIX)) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= WEBDRIVER_TOKEN_PREFIX.length) return null;
    const body = token.slice(0, dot);
    let claims: WebDriverTokenClaims;
    try {
      claims = JSON.parse(
        Buffer.from(body.slice(WEBDRIVER_TOKEN_PREFIX.length), 'base64url').toString('utf8'),
      );
    } catch {
      return null;
    }
    if (!claims || typeof claims !== 'object') return null;
    const key = this.keys.find((k) => k.kid === claims.kid);
    if (!key || !safeEqual(token.slice(dot + 1), this.sign(key, body))) return null;
    if (claims.aud !== 'webdriver') return null;
    if (typeof claims.org !== 'string' || typeof claims.act?.id !== 'string') return null;
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return null;
    if (!decodeVia(claims.via)) return null;
    const now = this.now();
    if (claims.iat > now + MAX_FUTURE_SKEW_MS || now >= claims.exp) return null;
    return claims;
  }

  private sign(key: SigningKey, body: string): string {
    return createHmac('sha256', key.secret).update(body).digest('base64url');
  }
}
