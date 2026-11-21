export interface HubConfig {
  port: number;
  dbProvider: 'postgresql' | 'sqlite';
  databaseUrl: string;
  nodeToken: string | null;
  apiKey: string | null;
  allowedOrigins: string[];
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
    isMultiNode: nodeToken !== null,
    devMode: env.NODE_ENV !== 'production',
  };
}
