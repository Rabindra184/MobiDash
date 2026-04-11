import { initTelemetry, shutdownTelemetry } from '@xenon/core';

export { shutdownTelemetry };

export function startHubTelemetry(): void {
  initTelemetry({
    serviceName:    'xenon-hub',
    serviceVersion: process.env.npm_package_version ?? '0.0.0',
  });
}
