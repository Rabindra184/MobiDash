#!/usr/bin/env node
import { randomUUID }          from 'crypto';
import { parseNodeConfig }     from './config';
import { HubClient }           from './hub-client/HubClient';
import { DeviceWatcher }       from './device/DeviceWatcher';
import { StreamManager }       from './stream/StreamManager';
import { VideoPipelineService } from './stream/VideoPipelineService';
import { LocalSessionManager } from './session/LocalSessionManager';
import { CommandInterceptor }  from './session/CommandInterceptor';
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

  const processRegistry   = new ProcessRegistry();
  const streamManager     = new StreamManager({ processRegistry, maxConcurrent: config.maxFfmpeg });
  const videoPipeline     = new VideoPipelineService({ processRegistry });
  const orchestrator      = new HealingOrchestrator();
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

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _interceptor = new CommandInterceptor({
      orchestrator,
      aiCommandService,
      hubClient,
      enableSelfHealing: true,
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
