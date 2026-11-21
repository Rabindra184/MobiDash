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

  async resolve(c: Credential | null): Promise<Principal | null> {
    const { bootstrapKey, devMode, keys, sessions } = this.opts;
    if (!c) return !bootstrapKey && devMode ? BOOTSTRAP_PRINCIPAL : null;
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
