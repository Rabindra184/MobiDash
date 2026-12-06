import type { LoginRateLimiter } from './auth/LoginRateLimiter';
import { parseArtifactRetention, type ArtifactRetention } from './retention/policy';
import type { SlidingWindowLimiter } from './auth/SlidingWindowLimiter';
import { parseArtifactStorageConfig, type ArtifactStorageConfig } from './artifacts/config';
import { parseStreamTokenSecrets } from './auth/StreamTokens';
import { parseNodeTlsConfig, type NodeTlsConfig } from './node-gateway/NodeTls';

export interface HubConfig {
  port: number;
  dbProvider: 'postgresql' | 'sqlite';
  databaseUrl: string;
  /** XENON_NODE_TOKEN: an optional, reusable Node enrollment token into the default organisation. */
  nodeToken: string | null;
  /**
   * XENON_NODE_TLS_PORT / _CERT / _KEY (/ _HOST): the mutual-TLS listener for Node channels
   * (ADR-0016). Set, every Node must connect there with its pinned client certificate, and the
   * main listener refuses Node channels. It also turns on the v1 Node path without
   * XENON_NODE_TOKEN.
   */
  nodeTls?: NodeTlsConfig | null;
  apiKey: string | null;
  allowedOrigins: string[];
  /**
   * XENON_TRUST_PROXY: believe X-Forwarded-For/-Proto/-Host from one proxy hop (client address
   * for the sign-in limiter, HTTPS for the cookie, the Hub's own origin). Off unless set.
   */
  trustProxy?: boolean;
  /** XENON_PUBLIC_URL: the Hub's public base URL, used in invite and password-reset links. */
  publicUrl?: string;
  /** XENON_SMTP_URL: SMTP server for emailed invitation and reset links (a secret). */
  smtpUrl?: string;
  /** XENON_SMTP_FROM: the From address of those emails. */
  smtpFrom?: string;
  /** Counts failed one-time-link attempts per address; tests inject their own. */
  /** The sign-in limiter, shared with accept-invite's password check; tests inject their own. */
  loginLimiter?: LoginRateLimiter;
  /** Counts wrong second-factor codes per user (ADR-0052); tests inject one. */
  mfaLimiter?: LoginRateLimiter;
  /** How long an organisation's IP allowlist is cached (ADR-0053); tests shorten it. */
  ipPolicyTtlMs?: number;
  tokenLimiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
  /** Tests only: where SSO sends its Entra calls (a fake), instead of login.microsoftonline.com. */
  ssoAuthorityBase?: string;
  /** Tests only: the SSO routes' own failure limiter (by default 20 probes per address). */
  ssoLimiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
  /** Tests only: the bound on SSO starts per address (by default 60 a minute). */
  ssoStartWindow?: Pick<SlidingWindowLimiter, 'take'>;
  /**
   * XENON_MCP_REFRESH_IDLE_DAYS / XENON_MCP_REFRESH_MAX_DAYS (ADR-0045): an agent's sign-in ends
   * when its refresh token is unused this many days (30), or this many days after it began (90).
   */
  mcpRefreshIdleDays?: number;
  mcpRefreshMaxDays?: number;
  /** Tests only: the OAuth routes' per-address limiters, by route (ADR-0045). */
  oauthLimiters?: Partial<
    Record<'register' | 'authorize' | 'token' | 'revoke', Pick<SlidingWindowLimiter, 'take'>>
  >;
  /**
   * True unless NODE_ENV is 'production'. With no API key, dev mode admits every request until
   * the first usable admin key or admin user exists; from then on it is closed for good.
   */
  devMode: boolean;
  /** Tests only: replaces the database lookup that ends open dev mode. */
  adminExists?: () => Promise<boolean>;
  /** Tests only: how long open dev mode trusts a "no admin yet" answer (5 s by default). */
  openCheckTtlMs?: number;
  /** Object storage for artifacts (XENON_S3_*); absent when XENON_S3_BUCKET is not set. */
  artifacts?: ArtifactStorageConfig;
  /** XENON_AUDIT_RETENTION_DAYS: how long audit records are kept; 0 keeps them forever. 365. */
  auditRetentionDays?: number;
  /**
   * XENON_ARTIFACT_RETENTION[_<KIND>]_DAYS: the Hub's default retention per artifact kind
   * (docs/adr/0051); 0, the default, keeps forever. An organisation's own value wins.
   */
  artifactRetention?: ArtifactRetention;
  /**
   * XENON_STREAM_TOKEN_SECRET, split on commas: the first signs stream tokens, all verify
   * (ADR-0015). Unset: a random secret per process, so share links end when the Hub restarts.
   */
  streamTokenSecrets?: string[] | null;
  /**
   * XENON_WEBHOOK_ALLOW_PRIVATE: let v1 webhooks reach loopback and private networks (an on-prem
   * Jenkins, say). Off by default; cloud metadata and link-local addresses are refused either way.
   */
  webhookAllowPrivate?: boolean;
  /**
   * XENON_SSO_ALLOW_PRIVATE: a generic OpenID Connect provider (ADR-0054) may be at a loopback or
   * private address (a Keycloak on the LAN), and a loopback one over plain HTTP. Off by default.
   */
  ssoAllowPrivate?: boolean;
  /** XENON_WEBHOOK_RETENTION_DAYS: how long delivered and failed webhook deliveries are kept. 7. */
  webhookRetentionDays?: number;
  /**
   * XENON_SELF_HEALING: whether /wd/hub sessions heal root finds from learnt fingerprints by default
   * (docs/adr/0031). On unless `0`, `false`, `no` or `off`. A session's own `xenon:selfHealing`
   * (true or false) wins either way.
   */
  selfHealing?: boolean;
  /** XENON_HEALING_RETENTION_DAYS: how long heals are kept; 0 keeps them forever. 90. */
  healingRetentionDays?: number;
  /** XENON_METRICS_RETENTION_DAYS: how long session CPU and memory are kept; 0 forever. 30. */
  metricsRetentionDays?: number;
  /**
   * XENON_MANUAL_SESSION_GRACE_HOURS: how long an ended manual session the tester has not kept
   * stays (still keepable) before it is purged; 0 to 168, 24 by default. Every Hub should agree.
   */
  manualSessionGraceHours?: number;
}

/** A whole number of days, or the default when unset; a bad value refuses to start. */
function retentionDays(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 365;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error('XENON_AUDIT_RETENTION_DAYS must be a whole number of days (0 keeps forever)');
  }
  return n;
}

/** A whole number of days, 90 when unset; a bad value refuses to start. */
function healingRetention(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 90;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(
      'XENON_HEALING_RETENTION_DAYS must be a whole number of days (0 keeps forever)',
    );
  }
  return n;
}

/** A whole number of days, 30 when unset; a bad value refuses to start. */
function metricsRetention(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 30;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(
      'XENON_METRICS_RETENTION_DAYS must be a whole number of days (0 keeps forever)',
    );
  }
  return n;
}

/** Whole hours from 0 to 168, 24 when unset; a bad value refuses to start. */
function manualSessionGrace(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 24;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 168) {
    throw new Error('XENON_MANUAL_SESSION_GRACE_HOURS must be whole hours from 0 to 168');
  }
  return n;
}

/** At least one day; a bad value refuses to start. */
function webhookRetention(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 7;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('XENON_WEBHOOK_RETENTION_DAYS must be a whole number of days, at least 1');
  }
  return n;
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
    // Throws on a partial setting: the Hub refuses to start rather than run without mutual TLS.
    nodeTls: parseNodeTlsConfig(env),
    apiKey,
    allowedOrigins: origins,
    trustProxy: ['1', 'true', 'yes'].includes((env.XENON_TRUST_PROXY ?? '').trim().toLowerCase()),
    publicUrl: env.XENON_PUBLIC_URL?.trim() || undefined,
    smtpUrl: env.XENON_SMTP_URL?.trim() || undefined,
    smtpFrom: env.XENON_SMTP_FROM?.trim() || undefined,
    devMode: env.NODE_ENV !== 'production',
    artifacts: parseArtifactStorageConfig(env),
    auditRetentionDays: retentionDays(env.XENON_AUDIT_RETENTION_DAYS),
    artifactRetention: parseArtifactRetention(env),
    // Throws on a secret shorter than 32 characters: the Hub refuses to start.
    streamTokenSecrets: parseStreamTokenSecrets(env.XENON_STREAM_TOKEN_SECRET),
    ssoAllowPrivate: ['1', 'true', 'yes'].includes(
      (env.XENON_SSO_ALLOW_PRIVATE ?? '').trim().toLowerCase(),
    ),
    webhookAllowPrivate: ['1', 'true', 'yes'].includes(
      (env.XENON_WEBHOOK_ALLOW_PRIVATE ?? '').trim().toLowerCase(),
    ),
    webhookRetentionDays: webhookRetention(env.XENON_WEBHOOK_RETENTION_DAYS),
    selfHealing: !['0', 'false', 'no', 'off'].includes(
      (env.XENON_SELF_HEALING ?? '').trim().toLowerCase(),
    ),
    healingRetentionDays: healingRetention(env.XENON_HEALING_RETENTION_DAYS),
    metricsRetentionDays: metricsRetention(env.XENON_METRICS_RETENTION_DAYS),
    manualSessionGraceHours: manualSessionGrace(env.XENON_MANUAL_SESSION_GRACE_HOURS),
    mcpRefreshIdleDays: positiveDays(
      'XENON_MCP_REFRESH_IDLE_DAYS',
      env.XENON_MCP_REFRESH_IDLE_DAYS,
      30,
    ),
    mcpRefreshMaxDays: positiveDays(
      'XENON_MCP_REFRESH_MAX_DAYS',
      env.XENON_MCP_REFRESH_MAX_DAYS,
      90,
    ),
  };
}

/** A whole number of days above 0; unset is `fallback`, anything else refuses to start. */
function positiveDays(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a whole number of days above 0`);
  }
  return n;
}
