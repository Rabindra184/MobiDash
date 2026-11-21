import type { LoginRateLimiter } from './auth/LoginRateLimiter';

export interface HubConfig {
  port: number;
  dbProvider: 'postgresql' | 'sqlite';
  databaseUrl: string;
  nodeToken: string | null;
  apiKey: string | null;
  allowedOrigins: string[];
  /**
   * XENON_TRUST_PROXY: believe X-Forwarded-For/-Proto/-Host from one proxy hop (client address
   * for the sign-in limiter, HTTPS for the cookie, the Hub's own origin). Off unless set.
   */
  trustProxy?: boolean;
  /** XENON_PUBLIC_URL: the Hub's public base URL, used in invite and password-reset links. */
  publicUrl?: string;
  /** Counts failed one-time-link attempts per address; tests inject their own. */
  /** The sign-in limiter, shared with accept-invite's password check; tests inject their own. */
  loginLimiter?: LoginRateLimiter;
  tokenLimiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
  isMultiNode: boolean;
  /** True unless NODE_ENV is 'production'. With no API key, dev mode admits every request. */
  devMode: boolean;
}

export function parseConfig(env: Record<string, string | undefined> = process.env): HubConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL environment variable is required');

  const dbProvider = (env.XENON_DB_PROVIDER ?? 'sqlite') as 'postgresql' | 'sqlite';
  const nodeToken = env.XENON_NODE_TOKEN || null;
  const apiKey = env.XENON_API_KEY || null;
  const origins = env.XENON_ALLOWED_ORIGINS
    ? env.XENON_ALLOWED_ORIGINS.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    port: parseInt(env.XENON_PORT ?? '4723', 10),
    dbProvider,
    databaseUrl,
    nodeToken,
    apiKey,
    allowedOrigins: origins,
    trustProxy: ['1', 'true', 'yes'].includes((env.XENON_TRUST_PROXY ?? '').trim().toLowerCase()),
    publicUrl: env.XENON_PUBLIC_URL?.trim() || undefined,
    isMultiNode: nodeToken !== null,
    devMode: env.NODE_ENV !== 'production',
  };
}
