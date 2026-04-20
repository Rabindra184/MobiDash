#!/usr/bin/env node
import { startNodeTelemetry, shutdownTelemetry as shutdownOtel } from './telemetry';
startNodeTelemetry();
import { startHealthServer, stopHealthServer } from './health/healthServer';
import { randomUUID } from 'crypto';
import { parseNodeConfig } from './config';
import { HubClient } from './hub-client/HubClient';
import { DeviceWatcher } from './device/DeviceWatcher';
import { StreamManager } from './stream/StreamManager';
import { VideoPipelineService } from './stream/VideoPipelineService';
import { LocalSessionManager } from './session/LocalSessionManager';
import { AICommandService } from './session/AICommandService';
import { DeviceLogService } from './device/DeviceLogService';
import {
  ProcessRegistry,
  HealingOrchestrator,
  HealEtalonService,
  FuzzyXmlHealingProvider,
  VisualAiHealingProvider,
  LlmHealingProvider,
  AiService,
  PrismaHealEtalonStore,
  getDbClient,
  createLogger,
  HubEvents,
  NodeEvents,
} from '@xenon/core';
import type { AiProvider } from '@xenon/core';
import type { AllocatePayload, ReleasePayload, InstallAppPayload } from '@xenon/core';
import { AppInstallHandler } from './apps/AppInstallHandler';
import { DeviceResolver as InstallDeviceResolver } from './control/DeviceResolver';
import { AppiumServer } from './appium/AppiumServer';
import { XenonAppiumPlugin } from './appium/XenonAppiumPlugin';
import { AndroidStreamService as AndroidStream } from './stream/AndroidStreamService';
import { IOSStreamService as IOSStream } from './stream/IOSStreamService';
import { CommandInterceptor } from './session/CommandInterceptor';
import { OmniVisionService as OmniVision } from './vision/OmniVisionService';
import { VisionAssertionService } from './vision/VisionAssertionService';

const log = createLogger('XenonNode');

async function main(): Promise<void> {
  const config = parseNodeConfig();
  const nodeId = process.env.XENON_NODE_ID ?? randomUUID();
  const host = process.env.XENON_NODE_HOST ?? 'localhost';

  log.info(`Starting Xenon Node ${nodeId} (standalone: ${config.isStandalone})`);

  const healthPort = parseInt(process.env.XENON_HEALTH_PORT ?? '9090', 10);
  startHealthServer(healthPort).catch((err) => {
    console.error('Failed to start health server:', err);
  });

  const processRegistry = new ProcessRegistry();
  const streamManager = new StreamManager({ processRegistry, maxConcurrent: config.maxFfmpeg });
  const videoPipeline = new VideoPipelineService({ processRegistry });
  const etalonService = buildEtalonService();
  const aiService = buildAiService();
  if (aiService.isEnabled()) {
    log.info('Node-side AI healing enabled (tiers 4 + 5)');
  } else {
    log.info('Node-side AI healing disabled (no API key configured)');
  }
  const orchestrator = new HealingOrchestrator(
    etalonService,
    new FuzzyXmlHealingProvider(etalonService),
    undefined, // OCR default
    new VisualAiHealingProvider(aiService),
    new LlmHealingProvider(aiService),
  );

  const omniVisionService = new OmniVision({ aiService });
  const visionAssertion = new VisionAssertionService({ aiService });
  const aiCommandService = new AICommandService({
    orchestrator,
    omniVisionService,
    visionAssertionService: visionAssertion,
  });
  // Expose AI dispatcher to the Appium plugin so newMethodMap endpoints work.
  XenonAppiumPlugin.setAICommandService(aiCommandService);
  const sessionManager = new LocalSessionManager({
    orchestrator,
    streamManager,
    appiumPort: config.appiumPort,
  });
  const deviceWatcher = new DeviceWatcher();
  const deviceLogService = new DeviceLogService({ processRegistry });

  // Shared lightweight device store backing DeviceResolver + stream services.
  const deviceOverlay = new Map<string, Record<string, any>>();
  const deviceStore = {
    findDevice: async ({ udid }: { udid: string }) => {
      const base = deviceWatcher.getDevices().find((d: any) => d.udid === udid);
      if (!base) return null;
      return {
        ...base,
        platform: String((base as any).platform).toLowerCase(),
        ...(deviceOverlay.get(udid) ?? {}),
      } as any;
    },
    updateDevice: async (udid: string, _host: string | undefined, data: Record<string, any>) => {
      deviceOverlay.set(udid, { ...(deviceOverlay.get(udid) ?? {}), ...data });
    },
  };
  const androidStreamService = new AndroidStream(deviceStore);
  const iosStreamService = new IOSStream(deviceStore);

  // Prune overlay entries only after OVERLAY_GRACE_MS of absence, so transient
  // adb/USB flaps don't force a stream rebuild on the next ALLOCATE.
  const OVERLAY_GRACE_MS = parseInt(process.env.XENON_OVERLAY_GRACE_MS ?? '30000', 10);
  const overlayLastSeen = new Map<string, number>();
  deviceWatcher.on('update', (devices: any[]) => {
    const now = Date.now();
    const live = new Set((devices ?? []).map((d: any) => d.udid));
    for (const udid of live) overlayLastSeen.set(udid, now);
    for (const udid of [...deviceOverlay.keys()]) {
      if (live.has(udid)) continue;
      const last = overlayLastSeen.get(udid) ?? 0;
      if (now - last > OVERLAY_GRACE_MS) {
        deviceOverlay.delete(udid);
        overlayLastSeen.delete(udid);
      }
    }
  });

  // Orchestrator-facing interceptor wiring. Plugin picks this up via XenonAppiumPlugin.
  const healingAdapter = {
    async attemptHealing(sessionId: string, driver: any, strategy: string, selector: string) {
      const result: any = await orchestrator.heal({
        sessionId,
        selector,
        strategy,
        driver,
        // Lazy page source — only fuzzy-xml tier will actually fetch.
        getPageSource: driver?.getPageSource
          ? async () => {
              try {
                return (await driver.getPageSource()) ?? '';
              } catch (err: any) {
                log.debug(`getPageSource failed: ${err?.message ?? err}`);
                return '';
              }
            }
          : undefined,
      } as any);
      if (!result?.healed || !result.element) return null;
      const el = result.element as any;
      return {
        id: el.id ?? el.ELEMENT ?? '',
        confidence: result.confidence ?? el.confidence ?? 0,
        recommendedSelector: result.recommendedSelector ?? el.recommendedSelector ?? selector,
        tier: Number(result.tier ?? el.tier ?? 0),
        rect: el.rect,
        message: result.message ?? el.message,
      };
    },
  };

  let hubClient: HubClient | null = null;
  const hubClientProxy = {
    send: (event: string, payload: unknown) => hubClient?.send(event, payload),
    isConnected: () => !!hubClient?.isConnected(),
  };
  if (!config.isStandalone && config.hubUrl && config.nodeToken) {
    hubClient = new HubClient({
      hubUrl: config.hubUrl,
      nodeToken: config.nodeToken,
      nodeId,
      host,
      port: config.appiumPort,
    });

    hubClient.on(HubEvents.ALLOCATE, async (payload: AllocatePayload) => {
      log.info(`Received ALLOCATE for session ${payload.sessionId} device ${payload.deviceUdid}`);
      const dev = deviceWatcher.getDevices().find((d: any) => d.udid === payload.deviceUdid);
      const platform = (
        String((dev as any)?.platform ?? 'android').toLowerCase() === 'ios' ? 'ios' : 'android'
      ) as 'android' | 'ios';
      sessionManager.addSession(payload.sessionId, payload.deviceUdid, platform);

      let mjpegPort: number | undefined;
      try {
        if (platform === 'android' && androidStreamService) {
          const r = await androidStreamService.startStream(payload.deviceUdid);
          mjpegPort = r?.mjpegPort;
        } else if (platform === 'ios' && iosStreamService) {
          const r = await iosStreamService.startStream(payload.deviceUdid);
          mjpegPort = r?.mjpegPort;
        }
      } catch (err: any) {
        log.warn(`Stream start failed for ${payload.deviceUdid}: ${err.message}`);
      }

      videoPipeline
        .startRecording({ sessionId: payload.sessionId, udid: payload.deviceUdid, mjpegPort })
        .catch((err) => log.warn(`Video recording start failed: ${err.message}`));
      deviceLogService.startCapture(payload.deviceUdid, platform);
    });

    hubClient.on(HubEvents.RELEASE, async (payload: ReleasePayload) => {
      log.info(`Received RELEASE for session ${payload.sessionId}`);
      sessionManager.endSession(payload.sessionId);
      try {
        const videoPath = await videoPipeline.stopRecording(payload.sessionId);
        if (videoPath) {
          let sizeBytes: number | undefined;
          try {
            const fs = await import('fs');
            sizeBytes = fs.statSync(videoPath).size;
          } catch {
            /* file may not exist if ffmpeg bailed */
          }
          hubClient!.send(NodeEvents.VIDEO_RECORDED, {
            sessionId: payload.sessionId,
            path: videoPath,
            sizeBytes,
          });
          log.info(
            `Emitted VIDEO_RECORDED for ${payload.sessionId}: ${videoPath} (${sizeBytes ?? '?'} bytes)`,
          );
        }
      } catch (err: any) {
        log.warn(`Video recording finalise failed: ${err.message}`);
      }
    });

    // App install handler — Hub forwards install commands via hub:install_app
    const installResolver = new InstallDeviceResolver(deviceStore, [
      deviceWatcher.getAndroidManager() as any,
      deviceWatcher.getIosManager() as any,
    ]);
    const installHandler = new AppInstallHandler({ resolver: installResolver });

    hubClient.on(HubEvents.INSTALL_APP, async (payload: InstallAppPayload) => {
      log.info(`Received INSTALL_APP ${payload.installId} for device ${payload.udid}`);
      const result = await installHandler.handle(payload);
      hubClient!.send(NodeEvents.INSTALL_RESULT, result);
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

  // CommandInterceptor — bind to XenonAppiumPlugin so Appium routes driver commands through us.
  const commandInterceptor = new CommandInterceptor({
    orchestrator: healingAdapter,
    aiCommandService,
    hubClient: hubClientProxy,
    enableSelfHealing: process.env.XENON_SELF_HEALING !== 'false',
    omniVisionService,
    etalonService,
  });
  XenonAppiumPlugin.setInterceptor(commandInterceptor);

  // Start local Appium server unless explicitly disabled (e.g., tests)
  let appiumServer: AppiumServer | null = null;
  if (process.env.XENON_APPIUM_DISABLE !== 'true') {
    appiumServer = new AppiumServer({
      port: config.appiumPort,
      processRegistry,
      readyTimeoutMs: parseInt(process.env.XENON_APPIUM_READY_TIMEOUT_MS ?? '30000', 10),
      // Load the Xenon Orchestrator plugin so its newMethodMap custom endpoints are exposed.
      extraArgs: ['--use-plugins', 'xenon-orchestrator'],
    });
    try {
      await appiumServer.start();
    } catch (err: any) {
      log.error(`Failed to start Appium: ${err.message}`);
      appiumServer = null;
    }
  }

  const shutdown = async () => {
    log.info('Shutting down Xenon Node...');
    await stopHealthServer();
    await shutdownOtel();
    deviceWatcher.stop();
    streamManager.stopAll();
    await videoPipeline.cleanup();
    deviceLogService.stopAll();
    await appiumServer?.stop();
    processRegistry.killAll();
    hubClient?.disconnect();
    setTimeout(() => process.exit(0), 5_000);
    setTimeout(() => process.exit(1), 15_000);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  process.on('unhandledRejection', (reason) => {
    log.error(`Unhandled rejection: ${reason}`);
    shutdown();
  });

  log.info(`Xenon Node ready. Appium port: ${config.appiumPort}`);
}

function buildEtalonService(): HealEtalonService {
  if (!process.env.DATABASE_URL) return new HealEtalonService();
  try {
    return new HealEtalonService(new PrismaHealEtalonStore(getDbClient()));
  } catch (err: any) {
    log.warn(`Prisma init failed, falling back to in-memory etalon store: ${err.message}`);
    return new HealEtalonService();
  }
}

function buildAiService(): AiService {
  const explicit = (process.env.XENON_AI_PROVIDER as AiProvider | undefined) ?? undefined;
  const pick = (): { provider: AiProvider; apiKey: string } | null => {
    if (explicit && explicit !== 'none') {
      const envKey =
        explicit === 'anthropic'
          ? process.env.ANTHROPIC_API_KEY
          : explicit === 'gemini'
            ? process.env.GEMINI_API_KEY
            : explicit === 'openai'
              ? process.env.OPENAI_API_KEY
              : undefined;
      return envKey ? { provider: explicit, apiKey: envKey } : null;
    }
    if (process.env.ANTHROPIC_API_KEY)
      return { provider: 'anthropic', apiKey: process.env.ANTHROPIC_API_KEY };
    if (process.env.GEMINI_API_KEY)
      return { provider: 'gemini', apiKey: process.env.GEMINI_API_KEY };
    if (process.env.OPENAI_API_KEY)
      return { provider: 'openai', apiKey: process.env.OPENAI_API_KEY };
    return null;
  };
  const picked = pick();
  if (!picked) return new AiService({ provider: 'none' });
  return new AiService({
    provider: picked.provider,
    apiKey: picked.apiKey,
    model: process.env.XENON_AI_MODEL,
  });
}

// Only auto-run when invoked directly as a CLI (`node dist/index.js` or the
// `xenon-node` bin). When `@xenon/node` is required by Appium as a plugin
// manifest, we must not spawn a second full Node agent.
const isCliEntry = (() => {
  try {
    const entry = require.main?.filename;
    return entry === __filename;
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  main().catch((err) => {
    console.error('Node startup failed:', err);
    process.exit(1);
  });
}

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

export function mountControlRoutes(app: Application, deviceStore: any, managers: any[]): void {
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
    omniVision,
    inspector,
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
export { WdaBackedIosManager } from './device/WdaBackedIosManager';
export { AndroidAppProfiler } from './profiling/AndroidAppProfiler';
export type { ProfilingData as AndroidProfilingData } from './profiling/AndroidAppProfiler';
export { NetworkConditioningService } from './services/NetworkConditioningService';
export type {
  NetworkProfile,
  NetworkCondition,
  ConditioningTarget,
} from './services/NetworkConditioningService';
export { ResourceIsolationService } from './services/ResourceIsolationService';
export type { IsolationProfile } from './services/ResourceIsolationService';
export { IosTracker } from './device/IosTracker';
export { ChromeDriverManager } from './device/ChromeDriverManager';
export { OmniVisionService } from './vision/OmniVisionService';
export { InspectorService } from './inspector/InspectorService';
export { createControlRouter } from './control/ControlRouter';
export type { ControlRouterDeps } from './control/ControlRouter';
export { XenonAppiumPlugin } from './appium/XenonAppiumPlugin';
export { AppiumServer } from './appium/AppiumServer';
