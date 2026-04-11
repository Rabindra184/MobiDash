#!/usr/bin/env node
import { startHubTelemetry, shutdownTelemetry } from './telemetry';
startHubTelemetry();
import { parseConfig }      from './config';
import { createHubServer }  from './server';
import { createLogger }     from '@xenon/core';

const log = createLogger('Hub');

async function main(): Promise<void> {
  const config = parseConfig();
  log.info(`Starting Xenon Hub on port ${config.port} (${config.dbProvider})`);

  const server = await createHubServer(config);

  // Run zombie session cleanup on startup
  try {
    const { cleanupZombieSessions } = await import('./dashboard/services/session-service');
    const { getDbClient } = await import('@xenon/core');
    await cleanupZombieSessions([], getDbClient());
    log.info('Zombie session cleanup complete');
  } catch (err: any) {
    log.warn('Zombie session cleanup skipped: ' + err.message);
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
  process.on('SIGINT',  shutdown);
}

main().catch((err) => {
  console.error('Hub startup failed:', err);
  process.exit(1);
});

// ── Exported helpers ──
export { createControlProxyRouter } from './routers/control-proxy';
export type { NodeRegistry as ControlProxyNodeRegistry, HttpClient as ControlProxyHttpClient, ControlProxyDeps } from './routers/control-proxy';

import type { Application } from 'express';
import { createControlProxyRouter as _createControlProxyRouter } from './routers/control-proxy';
import { CONTROL_BASE_PATH } from '@xenon/core';

export function mountControlProxy(
  app: Application,
  nodeRegistry: any,
  httpClient: any,
): void {
  const controlProxy = _createControlProxyRouter({ nodeRegistry, httpClient });
  app.use(CONTROL_BASE_PATH, controlProxy);
}
