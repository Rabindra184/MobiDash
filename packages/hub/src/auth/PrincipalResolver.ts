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
   * With no bootstrap key in dev mode every caller is the bootstrap principal, including one that
   * presents a key or cookie nothing recognises (a stale dashboard key, say), as before
   * identities existed. A recognised credential still resolves to its own principal.
   */
  async resolve(c: Credential | null): Promise<Principal | null> {
    const { bootstrapKey, devMode } = this.opts;
    const open = !bootstrapKey && devMode;
    if (!c) return open ? BOOTSTRAP_PRINCIPAL : null;
    const found = await this.resolveCredential(c);
    return found ?? (open ? BOOTSTRAP_PRINCIPAL : null);
  }

  private async resolveCredential(c: Credential): Promise<Principal | null> {
    const { bootstrapKey, keys, sessions } = this.opts;
    if (c.kind === 'cookie') return sessions ? sessions.verify(c.token) : null;
    if (bootstrapKey && safeEqual(c.key, bootstrapKey)) return BOOTSTRAP_PRINCIPAL;
    return keys ? keys.verify(c.key) : null;
  }

  resolveRequest(
    req: http.IncomingMessage,
    opts?: { allowQuery?: boolean },
  ): Promise<Principal | null> {
    return this.resolve(extractCredential(req, opts));
  }
}
