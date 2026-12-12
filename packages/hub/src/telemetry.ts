import { initTelemetry, shutdownTelemetry } from '@xenon-device-management/core';
import { HUB_VERSION } from './version';

export { shutdownTelemetry };

export function startHubTelemetry(): void {
  initTelemetry({
    serviceName: 'xenon-hub',
    // The image starts node, not npm, so npm_package_version was never set there (0.0.0).
    serviceVersion: HUB_VERSION,
  });
}

/**
 * Flushes what telemetry still holds before the process exits, never waiting longer than `ms`:
 * an exit must not hang on a collector.
 */
export async function shutdownTelemetryWithin(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  try {
    await Promise.race([shutdownTelemetry(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
