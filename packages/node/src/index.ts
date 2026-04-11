#!/usr/bin/env node
import { startNodeTelemetry, shutdownTelemetry as shutdownOtel } from './telemetry';
startNodeTelemetry();
import { startHealthServer, stopHealthServer } from './health/healthServer';
import { randomUUID }          from 'crypto';
import { parseNodeConfig }     from './config';
import { HubClient }           from './hub-client/HubClient';
import { DeviceWatcher }       from './device/DeviceWatcher';
import { StreamManager }       from './stream/StreamManager';
import { VideoPipelineService } from './stream/VideoPipelineService';
import { LocalSessionManager } from './session/LocalSessionManager';
import { AICommandService }    from './session/AICommandService';
import { DeviceLogService }    from './device/DeviceLogService';
import { ProcessRegistry, HealingOrchestrator, createLogger, HubEvents } from '@xenon/core';
import type { AllocatePayload, ReleasePayload } from '@xenon/core';

const log = createLogger('XenonNode');

async function main(): Promise<void> {
  const config  = parseNodeConfig();
  const nodeId  = process.env.XENON_NODE_ID ?? randomUUID();
  const host    = process.env.XENON_NODE_HOST ?? 'localhost';

  log.info(`Starting Xenon Node ${nodeId} (standalone: ${config.isStandalone})`);

  const healthPort = parseInt(process.env.XENON_HEALTH_PORT ?? '9090', 10);
  startHealthServer(healthPort).catch((err) => {
    console.error('Failed to start health server:', err);
  });

  const processRegistry   = new ProcessRegistry();
  const streamManager     = new StreamManager({ processRegistry, maxConcurrent: config.maxFfmpeg });
  const videoPipeline     = new VideoPipelineService({ processRegistry });
  const orchestrator      = new HealingOrchestrator();
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const aiCommandService  = new AICommandService({ orchestrator });
  const sessionManager    = new LocalSessionManager({
    orchestrator,
    streamManager,
    appiumPort: config.appiumPort,
  });
  const deviceWatcher     = new DeviceWatcher();
  const deviceLogService  = new DeviceLogService({ processRegistry });

  let hubClient: HubClient | null = null;
  if (!config.isStandalone && config.hubUrl && config.nodeToken) {
    hubClient = new HubClient({
      hubUrl:    config.hubUrl,
      nodeToken: config.nodeToken,
      nodeId,
      host,
      port: config.appiumPort,
    });

    hubClient.on(HubEvents.ALLOCATE, (payload: AllocatePayload) => {
      log.info(`Received ALLOCATE for session ${payload.sessionId} device ${payload.deviceUdid}`);
      sessionManager.addSession(payload.sessionId, payload.deviceUdid, 'android');
      videoPipeline.startRecording({ sessionId: payload.sessionId, udid: payload.deviceUdid });
      deviceLogService.startCapture(payload.deviceUdid, 'android');
    });

    hubClient.on(HubEvents.RELEASE, (payload: ReleasePayload) => {
      log.info(`Received RELEASE for session ${payload.sessionId}`);
      sessionManager.endSession(payload.sessionId);
      videoPipeline.stopRecording(payload.sessionId);
    });

    deviceWatcher.on('update', (devices) => {
      hubClient!.sendDeviceUpdate(devices);
    });

    setInterval(() => {
      const logs = deviceLogService.flush();
      if (logs.length > 0) {
        hubClient!.send('node:logs', { nodeId, logs });
      }
    }, 5_000);

    setInterval(() => {
      hubClient!.sendHeartbeat(deviceWatcher.getDevices().length);
    }, 5_000);

    hubClient.connect();
  }

  deviceWatcher.start(10_000);

  const shutdown = async () => {
    log.info('Shutting down Xenon Node...');
    await stopHealthServer();
    await shutdownOtel();
    deviceWatcher.stop();
    streamManager.stopAll();
    await videoPipeline.cleanup();
    deviceLogService.stopAll();
    processRegistry.killAll();
    hubClient?.disconnect();
    setTimeout(() => process.exit(0), 5_000);
    setTimeout(() => process.exit(1), 15_000);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT',  shutdown);

  process.on('unhandledRejection', (reason) => {
    log.error(`Unhandled rejection: ${reason}`);
    shutdown();
  });

  log.info(`Xenon Node ready. Appium port: ${config.appiumPort}`);
}

main().catch((err) => {
  console.error('Node startup failed:', err);
  process.exit(1);
});

// ── Exported helper for embedding ControlRouter in an external Express app ──
import type { Application } from 'express';
import { createControlRouter } from './control/ControlRouter';
import { DeviceResolver } from './control/DeviceResolver';
import { MjpegProxyCache } from './control/MjpegProxyCache';
import { AndroidStreamService } from './stream/AndroidStreamService';
import { IOSStreamService } from './stream/IOSStreamService';
import { OmniVisionService } from './vision/OmniVisionService';
import { InspectorService } from './inspector/InspectorService';
import { CONTROL_BASE_PATH } from '@xenon/core';

export function mountControlRoutes(
  app: Application,
  deviceStore: any,
  managers: any[],
): void {
  const resolver = new DeviceResolver(deviceStore, managers);
  const androidStream = new AndroidStreamService(deviceStore);
  const iosStream = new IOSStreamService(deviceStore);
  const proxyCache = new MjpegProxyCache();
  const omniVision = new OmniVisionService();
  const inspector = new InspectorService(resolver);

  const controlRouter = createControlRouter({
    resolver,
    androidStream,
    iosStream,
    proxyCache,
    omniVision: omniVision as any,
    inspector: inspector as any,
  });

  app.use(CONTROL_BASE_PATH, controlRouter);
}

// Public API re-exports
export { DeviceResolver } from './control/DeviceResolver';
export { MjpegProxyCache } from './control/MjpegProxyCache';
export { AndroidStreamService } from './stream/AndroidStreamService';
export { IOSStreamService } from './stream/IOSStreamService';
export { UniversalMjpegProxy } from './stream/UniversalMjpegProxy';
export { WDAClient } from './wda/WDAClient';
export { OmniVisionService } from './vision/OmniVisionService';
export { InspectorService } from './inspector/InspectorService';
export { createControlRouter } from './control/ControlRouter';
export type { ControlRouterDeps } from './control/ControlRouter';
