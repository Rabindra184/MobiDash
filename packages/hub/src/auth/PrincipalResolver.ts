import type * as http from 'http';
import { extractCredential, type Credential } from './credentials';
import { BOOTSTRAP_PRINCIPAL, type Principal } from './principal';
import { safeEqual } from './secrets';

/** Resolves an API key to its principal; implemented by the key service. */
export interface KeyVerifier {
  verify(key: string): Promise<Principal | null>;
}

/** Resolves a session cookie token to its principal; implemented by the session service. */
export interface SessionVerifier {
  verify(token: string): Promise<Principal | null>;
}

export interface PrincipalResolverOptions {
  /** `XENON_API_KEY`, when set. Grants the bootstrap principal. */
  bootstrapKey: string | null;
  /** True outside production: with no bootstrap key, an unauthenticated request is the bootstrap principal. */
  devMode: boolean;
  keys?: KeyVerifier;
  sessions?: SessionVerifier;
}

export class PrincipalResolver {
  constructor(private readonly opts: PrincipalResolverOptions) {}

  /**
   * With no bootstrap key in dev mode, a caller with no credential, or with a legacy key string
   * (not `xk_`), is the bootstrap principal, as before identities existed. A key that starts with
   * `xk_` and a session cookie are real credentials: they resolve through their verifier or not
   * at all, so a revoked key or an expired session is never quietly upgraded to admin. A cookie
   * that does not verify falls through to a key sent beside it, never to the open dev mode.
   */
  async resolve(c: Credential | null): Promise<Principal | null> {
    const { bootstrapKey, devMode, keys, sessions } = this.opts;
    const open = !bootstrapKey && devMode;
    if (!c) return open ? BOOTSTRAP_PRINCIPAL : null;
    if (c.kind === 'cookie') {
      // A verifier error propagates (503); only a cookie that does not verify falls through.
      const viaCookie = sessions ? await sessions.verify(c.token) : null;
      if (viaCookie) return viaCookie;
      return c.fallback ? this.resolve(c.fallback) : null;
    }
    if (bootstrapKey && safeEqual(c.key, bootstrapKey)) return BOOTSTRAP_PRINCIPAL;
    if (c.key.startsWith('xk_')) return keys ? keys.verify(c.key) : null;
    const found = keys ? await keys.verify(c.key) : null;
    return found ?? (open ? BOOTSTRAP_PRINCIPAL : null);
  }

  resolveRequest(
    req: http.IncomingMessage,
    opts?: { allowQuery?: boolean },
  ): Promise<Principal | null> {
    return this.resolve(extractCredential(req, opts));
  }
}
