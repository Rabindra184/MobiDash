import type * as http from 'http';
import { createLogger } from '@xenon/core';
import { extractCredential, type Credential } from './credentials';
import { BOOTSTRAP_PRINCIPAL, type Principal } from './principal';
import { safeEqual } from './secrets';

const log = createLogger('Auth');

/** How long a "no admin exists yet" answer is trusted before open dev mode asks again. */
export const OPEN_CHECK_TTL_MS = 5_000;

/** Resolves an API key to its principal; implemented by the key service. */
export interface KeyVerifier {
  verify(key: string): Promise<Principal | null>;
}

/** How a credential is resolved. */
export interface ResolveOptions {
  /**
   * False for a background re-check (an open /dashboard socket): it must not count as use, or an
   * open tab would keep its session from ever going idle. True by default.
   */
  touch?: boolean;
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
}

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
    const { bootstrapKey, keys, sessions } = this.opts;
    if (!c) return (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
    // A malformed explicit credential: fail closed, never the cookie or open dev mode.
    if (c.kind === 'invalid') return null;
    if (c.kind === 'cookie') {
      // A verifier error propagates (503).
      return sessions ? sessions.verify(c.token, opts) : null;
    }
    if (bootstrapKey && safeEqual(c.key, bootstrapKey)) return BOOTSTRAP_PRINCIPAL;
    if (c.key.startsWith('xk_')) return keys ? keys.verify(c.key) : null;
    const found = keys ? await keys.verify(c.key) : null;
    if (found) return found;
    return (await this.isOpen()) ? BOOTSTRAP_PRINCIPAL : null;
  }

  resolveRequest(req: http.IncomingMessage): Promise<Principal | null> {
    return this.resolve(extractCredential(req));
  }
}
