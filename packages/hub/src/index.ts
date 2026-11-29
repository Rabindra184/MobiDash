#!/usr/bin/env node
import { createLogger } from '@xenon/core';

const log = createLogger('Hub');

async function main(): Promise<void> {
  const { startHubTelemetry, shutdownTelemetry } = await import('./telemetry');
  startHubTelemetry();
  const { parseConfig } = await import('./config');
  const { createHubServer } = await import('./server');
  const { checkAuthStartup } = await import('./auth/startup');

  const config = parseConfig();
  const auth = await checkAuthStartup(
    config,
    // Only consulted in production with no XENON_API_KEY; opens the database lazily.
    async () => {
      const { getDbClient } = await import('@xenon/core');
      const { ApiKeyService } = await import('./auth/ApiKeyService');
      return new ApiKeyService(getDbClient()).hasUsableAdminKey();
    },
    async () => {
      const { getDbClient } = await import('@xenon/core');
      const { UserService } = await import('./auth/UserService');
      return new UserService(getDbClient()).hasUsableAdminUser();
    },
  );
  if (auth.refuse) {
    log.error(auth.refuse);
    process.exit(1);
  }
  if (auth.warn) log.warn(auth.warn);
  log.info(`Starting Xenon Hub on port ${config.port} (${config.dbProvider})`);

  const server = await createHubServer(config);

  // Before listening: fail the `running` sessions a restart orphaned. A session whose ownership
  // lease is still live keeps running; its Node holds the device across the restart.
  try {
    const failed = await server.recoverOrphanedSessions();
    log.info(`Session recovery: ${failed} orphaned session(s) failed (hub_restart)`);
  } catch (err: any) {
    log.warn('Session recovery skipped: ' + err.message);
  }

  // Legacy webhooks (the WebhookConfig table) no longer fire since XEN-070: say so once at start.
  // Raw SQL, and any failure ignored, so a database without the table (dropped later) is fine.
  try {
    const { getDbClient } = await import('@xenon/core');
    const rows = (await (getDbClient() as any).$queryRawUnsafe(
      'SELECT COUNT(*)::int AS n FROM "WebhookConfig"',
    )) as Array<{ n: number }>;
    const n = Number(rows?.[0]?.n ?? 0);
    if (n > 0) {
      log.warn(
        `${n} legacy webhook(s) (WebhookConfig) no longer fire; re-create them under ` +
          "/xenon/api/v1/webhooks (the dashboard's Webhooks page).",
      );
    }
  } catch {
    // No table (or no database yet): nothing to warn about.
  }

  server.listen(config.port, () => {
    log.info(`Xenon Hub listening on :${config.port}`);
    log.info(`Dashboard: http://localhost:${config.port}/xenon/`);
    log.info(`API:       http://localhost:${config.port}/xenon/api/`);
    log.info(`Health:    http://localhost:${config.port}/xenon/health`);
  });

  const shutdown = async () => {
    log.info('Shutting down Hub...');
    await shutdownTelemetry();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[2] === 'admin') {
  // `xenon-hub admin ...` never starts the server or telemetry: stdout carries the result only.
  import('./cli/admin').then(
    ({ runAdminCli }) => runAdminCli(process.argv.slice(3)).then((code) => process.exit(code)),
    (err) => {
      process.stderr.write(`${(err as Error).message}\n`);
      process.exit(1);
    },
  );
} else {
  main().catch((err) => {
    console.error('Hub startup failed:', err);
    process.exit(1);
  });
}
