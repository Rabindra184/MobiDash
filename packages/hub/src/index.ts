#!/usr/bin/env node
import { createLogger } from '@xenon-device-management/core';

const log = createLogger('Hub');

/** How long an exit waits for telemetry to flush its last spans and log lines. */
const EXIT_TELEMETRY_MS = 5_000;

async function main(): Promise<void> {
  const { startHubTelemetry, shutdownTelemetryWithin } = await import('./telemetry');
  startHubTelemetry();
  const { parseConfig } = await import('./config');
  const { createHubServer } = await import('./server');
  const { checkAuthStartup } = await import('./auth/startup');

  const config = parseConfig();
  const auth = await checkAuthStartup(
    config,
    // Only consulted in production with no XENON_API_KEY; opens the database lazily.
    async () => {
      const { getDbClient } = await import('@xenon-device-management/core');
      const { ApiKeyService } = await import('./auth/ApiKeyService');
      return new ApiKeyService(getDbClient()).hasUsableAdminKey();
    },
    async () => {
      const { getDbClient } = await import('@xenon-device-management/core');
      const { UserService } = await import('./auth/UserService');
      return new UserService(getDbClient()).hasUsableAdminUser();
    },
  );
  if (auth.refuse) {
    log.error(auth.refuse);
    await shutdownTelemetryWithin(EXIT_TELEMETRY_MS);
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

  server.listen(config.port, () => {
    log.info(`Xenon Hub listening on :${config.port}`);
    log.info(`Dashboard: http://localhost:${config.port}/xenon/`);
    log.info(`API:       http://localhost:${config.port}/xenon/api/`);
    log.info(`Health:    http://localhost:${config.port}/xenon/health`);
  });

  const shutdown = async () => {
    log.info('Shutting down Hub...');
    // Armed first, so nothing below (a silent collector included) can keep the process alive.
    setTimeout(() => process.exit(1), 10_000);
    await shutdownTelemetryWithin(EXIT_TELEMETRY_MS);
    server.close(() => process.exit(0));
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
  main().catch(async (err) => {
    console.error('Hub startup failed:', err);
    // Telemetry may have started before the failure; loading the module starts nothing.
    try {
      const { shutdownTelemetryWithin } = await import('./telemetry');
      await shutdownTelemetryWithin(EXIT_TELEMETRY_MS);
    } finally {
      process.exit(1);
    }
  });
}
