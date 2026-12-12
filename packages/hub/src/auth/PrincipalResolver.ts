import type * as http from 'http';
import { createLogger } from '@xenon-device-management/core';
import { extractCredential, isOAuthToken, type Credential } from './credentials';
import { BOOTSTRAP_PRINCIPAL, can, type Permission, type Principal } from './principal';
import { safeEqual } from './secrets';
import type { IpPolicy } from './ipAllowlist';
import {
  decodeVia,
  type StreamTokenClaims,
  type StreamTokens,
  type StreamTarget,
} from './StreamTokens';

const log = createLogger('Auth');

/** How long a "no admin exists yet" answer is trusted before open dev mode asks again. */
export const OPEN_CHECK_TTL_MS = 5_000;

/** Resolves an API key to its principal; implemented by the key service. */
export interface KeyVerifier {
  /** `opts.touch` false: a background re-check, not a use of the key (`last_used_at` stays). */
  verify(key: string, opts?: ResolveOptions): Promise<Principal | null>;
}

/** How a credential is resolved. */
export interface ResolveOptions {
  /**
   * False for a background re-check (an open /dashboard socket): it must not count as use, or an
   * open tab would keep its session from ever going idle. True by default.
   */
  touch?: boolean;
  /**
   * True when re-checking a credential that already opened a connection still open (a stream
   * viewer): an own stream token is then not refused for having expired, only for what it stands
   * on no longer resolving (ADR-0015). A share link's expiry always counts.
   */
  admitted?: boolean;
}

/** What a stream token stands on, looked up by id on every use (ADR-0015). */
export interface StreamTokenMinters {
  keyById(keyId: string): Promise<Principal | null>;
  sessionById(sessionId: string): Promise<Principal | null>;
  user(userId: string, orgId: string, issuedAt: Date): Promise<Principal | null>;
  /** An agent's OAuth grant (ADR-0045), live and its user still a member; else null. */
  grantById?(grantId: string): Promise<Principal | null>;
}

/** Resolves an agent's OAuth access token (`xoa_…`, ADR-0045); implemented by the OAuth service. */
export interface OAuthTokenVerifier {
  verifyAccessToken(token: string): Promise<Principal | null>;
}

/** Resolves a session cookie token to its principal; implemented by the session service. */
export interface SessionVerifier {
  verify(token: string, opts?: ResolveOptions): Promise<Principal | null>;
}

export interface PrincipalResolverOptions {
  /** `XENON_API_KEY`, when set. Grants the bootstrap principal. */
  bootstrapKey: string | null;
  /**
   * True outside production: with no bootstrap key, an unauthenticated request is the bootstrap
   * principal, but only while `adminExists` reports no usable admin key or admin user.
   */
  devMode: boolean;
  /**
   * Whether a usable admin key or admin user exists. Once it answers true, open dev mode ends for
   * the life of the process. An error refuses the request (503), never opens it. Without it
   * (unit tests only) open dev mode never ends.
   */
  adminExists?: () => Promise<boolean>;
  /** How long a false answer of `adminExists` is trusted; OPEN_CHECK_TTL_MS by default. */
  openCheckTtlMs?: number;
  keys?: KeyVerifier;
  sessions?: SessionVerifier;
  /** Signed stream tokens; without them a `?token=` resolves to nothing. */
  streamTokens?: StreamTokens;
  minters?: StreamTokenMinters;
  /** Agents' OAuth access tokens; without it one resolves to nothing. */
  oauth?: OAuthTokenVerifier;
  /**
   * Per-organisation IP allowlists (ADR-0053): a principal of an organisation whose list does not
   * hold the credential's address is refused. The bootstrap key is never refused (the operator's
   * own recovery path). Without it nothing is checked.
   */
  ipPolicy?: IpPolicy;
}

/** What resolving a credential came to: a principal, nothing (401), or refused by address (403). */
export type ResolveOutcome =
  | { principal: Principal; denied?: undefined }
  | { principal: null; denied?: undefined }
  | {
      principal: null;
      denied: 'ip_not_allowed';
      orgId: string;
      /**
       * Who it would have been. Only signing out uses it: a person on a refused network must
       * still be able to end their own browser session.
       */
      refused: Principal;
    };

export class PrincipalResolver {
  /** Set once an admin was seen: open dev mode is over for this process. */
  private openClosed = false;
  private openCheckedAt = -Infinity;
  private openCheck: Promise<boolean> | null = null;

  constructor(private readonly opts: PrincipalResolverOptions) {}

  /**
   * Whether an anonymous caller is the bootstrap principal right now: dev mode, no bootstrap key,
   * and no usable admin key or admin user yet. Rejects when that cannot be checked.
   */
  isOpen(): Promise<boolean> {
    const { bootstrapKey, devMode, adminExists } = this.opts;
    if (bootstrapKey || !devMode || this.openClosed) return Promise.resolve(false);
    if (!adminExists) return Promise.resolve(true);
    if (this.openCheck) return this.openCheck;
    const ttl = this.opts.openCheckTtlMs ?? OPEN_CHECK_TTL_MS;
    if (Date.now() - this.openCheckedAt < ttl) return Promise.resolve(true);
    const check = adminExists()
      .then((exists) => {
        if (exists) {
          this.closeOpenMode();
          return false;
        }
        this.openCheckedAt = Date.now();
        return true;
      })
      .finally(() => {
        if (this.openCheck === check) this.openCheck = null;
      });
    this.openCheck = check;
    return check;
  }

  /** Ends open dev mode for the rest of the process; it is never re-opened. */
  closeOpenMode(): void {
    if (this.openClosed) return;
    this.openClosed = true;
    log.warn(
      'Open dev mode is now OFF: an admin key or admin user exists, so unauthenticated requests ' +
        'are refused from here on (until the Hub restarts with no admin).',
    );
  }

  /**
   * With no bootstrap key in dev mode, a caller with no credential, or with a legacy key string
   * (not `xk_`), is the bootstrap principal, as before identities existed, until the first admin
   * key or admin user exists (see `isOpen`). A key that starts with
   * `xk_` and a session cookie are real credentials: they resolve through their verifier or not
   * at all, so a revoked key or an expired session is never quietly upgraded to admin, and a
   * cookie that does not verify is never the open dev mode. A request carries one credential (see
   * `extractCredential`: an explicit key wins over the cookie), so nothing falls through.
   */
  async resolve(c: Credential | null, opts: ResolveOptions = {}): Promise<Principal | null> {
    return (await this.resolveOutcome(c, opts)).principal;
  }

  /**
   * `resolve`, telling a refusal by address (ADR-0053) apart from no principal, so an HTTP caller
   * can answer 403 instead of a 401 that a browser would take for "signed out".
   */
  async resolveOutcome(c: Credential | null, opts: ResolveOptions = {}): Promise<ResolveOutcome> {
    const principal = await this.resolveUnchecked(c, opts);
    if (!principal) return { principal: null };
    const policy = this.opts.ipPolicy;
    if (!policy || principal.via === 'bootstrap') return { principal };
    if (await policy.allows(principal.orgId, c?.address)) return { principal };
    return {
      principal: null,
      denied: 'ip_not_allowed',
      orgId: principal.orgId,
      refused: principal,
    };
  }

  private async resolveUnchecked(
    c: Credential | null,
    opts: ResolveOptions,
  ): Promise<Principal | null> {
    const { bootstrapKey, keys, sessions } = this.opts;
    if (!c) return (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
    // A malformed explicit credential: fail closed, never the cookie or open dev mode.
    if (c.kind === 'invalid') return null;
    if (c.kind === 'cookie') {
      // A verifier error propagates (503).
      return sessions ? sessions.verify(c.token, opts) : null;
    }
    if (c.kind === 'stream_token') return this.resolveStreamToken(c.token, c.target, opts);
    if (c.kind === 'webdriver_token') return this.resolveWebDriverToken(c.token);
    // Only `/xenon/mcp` reads an access token (`extractCredential`).
    if (c.kind === 'oauth_token') return this.opts.oauth?.verifyAccessToken(c.token) ?? null;
    // An OAuth token offered as a key (a stream socket's `{type: 'auth'}`, say) is never one, and
    // never falls through to open dev mode.
    if (isOAuthToken(c.key)) return null;
    if (bootstrapKey && safeEqual(c.key, bootstrapKey)) return BOOTSTRAP_PRINCIPAL;
    if (c.key.startsWith('xk_')) return keys ? keys.verify(c.key, opts) : null;
    const found = keys ? await keys.verify(c.key, opts) : null;
    if (found) return found;
    return (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
  }

  /**
   * A WebDriver token's principal (ADR-0030): its minter's actor, limited to starting and driving
   * sessions, while what it stands on still resolves to the same organisation and actor and still
   * holds `sessions:create`. Only `/wd/hub` reads one (`extractCredential`).
   */
  private async resolveWebDriverToken(token: string): Promise<Principal | null> {
    const { streamTokens } = this.opts;
    const claims = streamTokens?.verifyWebDriver(token);
    if (!claims) return null;
    const minter = await this.minterOf(decodeVia(claims.via)!, claims);
    if (!minter || minter.orgId !== claims.org) return null;
    if (minter.actor.type !== claims.act.t || minter.actor.id !== claims.act.id) return null;
    if (!can(minter, 'sessions:create')) return null;
    // artifacts:read: a session may name a library build as `xenon://<id>` (ADR-0060), which the
    // library reads as the caller; every route that serves artifacts is outside /wd/hub.
    const scopes = (
      ['sessions:create', 'devices:control', 'artifacts:read'] as Permission[]
    ).filter((perm) => can(minter, perm));
    return {
      orgId: minter.orgId,
      actor: minter.actor,
      role: minter.role,
      platformAdmin: minter.platformAdmin,
      scopes,
      ...(minter.keyId ? { keyId: minter.keyId } : {}),
      // A key limited to a team stays limited through what it mints (ADR-0038).
      ...(minter.teamId ? { teamId: minter.teamId } : {}),
      ...(minter.sessionId ? { sessionId: minter.sessionId } : {}),
      ...(minter.grantId ? { grantId: minter.grantId } : {}),
      credentialExpiresAt: claims.exp,
      via: 'webdriver_token',
    };
  }

  /** What a signed token stands on, resolved again now. */
  private async minterOf(
    via: NonNullable<ReturnType<typeof decodeVia>>,
    claims: { act: { t: string; id: string }; org: string; iat: number },
  ): Promise<Principal | null> {
    const { minters, bootstrapKey } = this.opts;
    switch (via.kind) {
      case 'key':
        return minters ? minters.keyById(via.keyId) : null;
      case 'session':
        return minters ? minters.sessionById(via.sessionId) : null;
      case 'user':
        return minters && claims.act.t === 'user'
          ? minters.user(claims.act.id, claims.org, new Date(claims.iat))
          : null;
      case 'bootstrap':
        return bootstrapKey ? BOOTSTRAP_PRINCIPAL : null;
      case 'open':
        return (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
      case 'grant':
        return minters?.grantById ? minters.grantById(via.grantId) : null;
    }
  }

  /**
   * A stream token's principal (ADR-0015): view only, for its one target, in its minter's
   * organisation. The signature is not enough: what the token stands on (a key, a browser session,
   * the user, the bootstrap key, open dev mode) is resolved again on every use and must still be
   * the same organisation and actor, holding `streams:view`, and `streams:share` for a share link.
   */
  private async resolveStreamToken(
    token: string,
    target: StreamTarget,
    opts: ResolveOptions,
  ): Promise<Principal | null> {
    const { streamTokens, minters, bootstrapKey } = this.opts;
    if (!streamTokens) return null;
    // An own token only has to open the viewer in time; a share link expires while watched too.
    const claims = streamTokens.verify(token, target, { ignoreExpiry: opts.admitted === true });
    if (!claims) return null;
    if (claims.use === 'share' && Date.now() >= claims.exp) return null;
    const via = decodeVia(claims.via)!;
    let minter: Principal | null = null;
    switch (via.kind) {
      case 'key':
        minter = minters ? await minters.keyById(via.keyId) : null;
        break;
      case 'session':
        minter = minters ? await minters.sessionById(via.sessionId) : null;
        break;
      case 'user':
        minter =
          minters && claims.act.t === 'user'
            ? await minters.user(claims.act.id, claims.org, new Date(claims.iat))
            : null;
        break;
      case 'bootstrap':
        minter = bootstrapKey ? BOOTSTRAP_PRINCIPAL : null;
        break;
      case 'open':
        minter = (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
        break;
      case 'grant':
        // An agent's grant mints WebDriver tokens only, never a stream token.
        minter = null;
        break;
    }
    if (!minter || minter.orgId !== claims.org) return null;
    if (minter.actor.type !== claims.act.t || minter.actor.id !== claims.act.id) return null;
    const needs = streamTokenNeeds(claims);
    if (!needs.every((perm) => can(minter!, perm))) return null;
    // An own token opens once; re-checks of the connection it opened are not uses.
    if (claims.use === 'own' && opts.admitted !== true && !streamTokens.consumeOnce(claims)) {
      return null;
    }
    return {
      orgId: minter.orgId,
      actor: minter.actor,
      role: minter.role,
      platformAdmin: minter.platformAdmin,
      // View only: the narrowing every downstream check (`can`) applies.
      scopes: ['streams:view'],
      ...(minter.keyId ? { keyId: minter.keyId } : {}),
      // A key limited to a team stays limited through what it mints (ADR-0038).
      ...(minter.teamId ? { teamId: minter.teamId } : {}),
      ...(minter.sessionId ? { sessionId: minter.sessionId } : {}),
      via: 'stream_token',
      stream: {
        target: claims.tgt,
        ...(claims.dev ? { deviceId: claims.dev } : {}),
        ...(claims.udid ? { udid: claims.udid } : {}),
        use: claims.use,
        expiresAt: claims.exp,
      },
    };
  }

  resolveRequest(req: http.IncomingMessage): Promise<Principal | null> {
    return this.resolve(extractCredential(req));
  }

  resolveRequestOutcome(req: http.IncomingMessage): Promise<ResolveOutcome> {
    return this.resolveOutcome(extractCredential(req));
  }
}

/** What the minter must still hold for a token to resolve. */
export function streamTokenNeeds(claims: Pick<StreamTokenClaims, 'use'>): Permission[] {
  const needs: Permission[] = ['streams:view'];
  if (claims.use === 'share') needs.push('streams:share');
  return needs;
}
