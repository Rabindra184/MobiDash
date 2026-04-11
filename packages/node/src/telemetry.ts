import { initTelemetry, shutdownTelemetry } from '@xenon/core';

export { shutdownTelemetry };

export function startNodeTelemetry(): void {
  initTelemetry({
    serviceName:    'xenon-node',
    serviceVersion: process.env.npm_package_version ?? '0.0.0',
  });
}
