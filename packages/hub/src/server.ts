import http              from 'http';
import express           from 'express';
import cors              from 'cors';
import helmet            from 'helmet';
import { Server }        from 'socket.io';
import {
  NodeEvents,
  HubEvents,
  createLogger,
} from '@xenon/core';
import type { RegisterPayload, HeartbeatPayload, DeviceUpdatePayload, SessionEndedPayload } from '@xenon/core';
import type { HubConfig }     from './config';
import { NodeRegistry }       from './node-registry/NodeRegistry';
import { DeviceAllocator }    from './allocation/DeviceAllocator';
import { SessionRouter }      from './session/SessionRouter';
import { BuildService }       from './build/BuildService';
import { mountRouters }       from './routers';

const log = createLogger('HubServer');

export async function createHubServer(config: HubConfig): Promise<http.Server> {
  const app    = express();
  const server = http.createServer(app);

  // ── Middleware ───
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json());
  app.use(cors({
    origin: config.allowedOrigins.length > 0 ? config.allowedOrigins : false,
  }));

  // ── Socket.io ───
  const io = new Server(server, { cors: { origin: config.allowedOrigins } });

  // ── Core services ───
  const nodeRegistry = new NodeRegistry();

  const allocator = new DeviceAllocator({
    getNodes: () => nodeRegistry.getAll(),
  });

  const sessionRouter = new SessionRouter({
    allocator,
    emitToNode: (socketId, event, payload) => {
      io.of('/nodes').to(socketId).emit(event, payload);
    },
    sessionTtlMs: 30 * 60 * 1000,
  });

  // ── BuildService (Prisma-backed, with in-memory stub fallback) ───
  let buildService: BuildService;
  try {
    const { getDbClient } = await import('@xenon/core');
    const { createPrismaBuildServiceDeps } = await import('./build/PrismaBuildServiceDeps');
    const prisma = getDbClient();
    buildService = new BuildService(createPrismaBuildServiceDeps(prisma));
    log.info('BuildService wired to Prisma');
  } catch (err: any) {
    log.warn('BuildService fell back to in-memory stub: ' + err.message);
    buildService = new BuildService();
  }

  // ── /nodes namespace (Hub ↔ Node) ───
  const nodesNs = io.of('/nodes');

  if (config.isMultiNode && config.nodeToken) {
    nodesNs.use((socket, next) => {
      if (socket.handshake.auth?.token === config.nodeToken) return next();
      next(new Error('UNAUTHORIZED'));
    });
  }

  nodesNs.on('connection', (socket) => {
    log.info(`Node socket connected: ${socket.id}`);

    socket.on(NodeEvents.REGISTER, (payload: RegisterPayload) => {
      nodeRegistry.register(socket.id, payload);
      socket.emit(HubEvents.NODE_ACK, { nodeId: payload.nodeId });
    });

    socket.on(NodeEvents.HEARTBEAT, (_payload: HeartbeatPayload) => {
      nodeRegistry.heartbeat(socket.id);
    });

    socket.on(NodeEvents.DEVICE_UPDATE, (payload: DeviceUpdatePayload) => {
      nodeRegistry.updateDevices(socket.id, payload.devices);
    });

    socket.on(NodeEvents.SESSION_ENDED, (payload: SessionEndedPayload & { deviceUdid?: string }) => {
      allocator.release(payload.deviceUdid ?? '');
    });

    socket.on('disconnect', () => {
      log.warn(`Node socket disconnected: ${socket.id}`);
      nodeRegistry.remove(socket.id);
    });
  });

  // ── /dashboard namespace (Hub ↔ Browser) ───
  io.of('/dashboard');

  // ── Node dead handler ───
  nodeRegistry.on('node:dead', (node) => {
    log.error(`Node declared dead: ${node.nodeId}`);
    io.of('/dashboard').emit('node:dead', { nodeId: node.nodeId, host: node.host });
  });

  nodeRegistry.start();

  // ── REST API ───
  mountRouters(app, { nodeRegistry, sessionRouter, buildService, apiKey: config.apiKey });

  // ── Dashboard services + router ───
  try {
    const { getDbClient } = await import('@xenon/core');
    const { createDashboardRouter } = await import('./routers/dashboard.router');
    const { DashboardBroadcaster } = await import('./dashboard/DashboardBroadcaster');
    const { DashboardEventHandler } = await import('./dashboard/DashboardEventHandler');
    const { FailureAnalysisService } = await import('./dashboard/FailureAnalysisService');
    const { MetricsService } = await import('./dashboard/services/metrics-service');
    const { WebConfigService } = await import('./dashboard/services/config-service');
    const { AIService } = await import('./services/AIService');

    const prisma = getDbClient();
    const metricsService = new MetricsService(prisma);
    const configService  = new WebConfigService(prisma);
    const aiService      = new AIService({});
    const failureAnalysis = new FailureAnalysisService(prisma, aiService);

    app.use('/xenon/api/dashboard', createDashboardRouter(prisma));
    // Services retained for event handler + future wiring
    void configService;

    // Initialize broadcaster on the existing io instance
    const broadcaster = new DashboardBroadcaster(io);
    const _eventHandler = new DashboardEventHandler(prisma, broadcaster, metricsService, failureAnalysis);

    // Allow browser clients to join the dashboard room
    io.of('/dashboard').on('connection', (socket) => {
      socket.join('dashboard');
      log.info(`Dashboard client connected: ${socket.id}`);
    });

    log.info('Dashboard services mounted at /xenon/api/dashboard');
  } catch (err: any) {
    log.warn('Failed to mount dashboard services: ' + err.message);
  }

  // ── Session lifecycle monitors (stub data sources for now) ───
  try {
    const { SessionHeartbeatMonitor } = await import('./session/SessionHeartbeatMonitor');
    const { SessionRecovery } = await import('./session/SessionRecovery');
    const { QueueProcessor } = await import('./session/QueueProcessor');
    const { getDbClient } = await import('@xenon/core');
    const prisma: any = getDbClient();

    // SessionRecovery: recover orphaned sessions from DB on startup
    const recovery = new SessionRecovery({
      findRunningSessions: async () => {
        return (await prisma.session.findMany({ where: { status: 'running' } })) as any;
      },
      pingNodeForSession: async (nodeId: string, _sessionId: string) => {
        return nodeRegistry.getAll().some((n) => n.nodeId === nodeId);
      },
      markSessionFailed: async (sessionId: string, reason: string) => {
        await prisma.session
          .update({
            where: { id: sessionId },
            data: { status: 'failed', failureReason: reason, endTime: new Date() },
          })
          .catch(() => {});
      },
      markSessionRecovered: async (_sessionId: string) => {
        /* no-op: session is still running */
      },
    });
    const recoverySummary = await recovery.recover();
    log.info(
      `Session recovery: ${recoverySummary.recovered} recovered, ${recoverySummary.failed} failed`,
    );

    // SessionHeartbeatMonitor (stub data sources)
    const heartbeatMonitor = new SessionHeartbeatMonitor({
      intervalMs: 5_000,
      getActiveSessions: () => [], // TODO: wire to SessionLifecycleService
      checkSessionHealth: async () => ({ isHealthy: true }),
      onSessionDead: async () => {},
      thresholdDegraded: 1,
      thresholdSuspect: 3,
      thresholdDead: 6,
    });
    heartbeatMonitor.start();
    log.info('SessionHeartbeatMonitor started with stub data sources');

    // QueueProcessor (stub data sources)
    const queueProcessor = new QueueProcessor({
      intervalMs: 10_000,
      findExpiredEntries: async () => [],
      markPendingFailed: async () => {},
      getAllPendingSessions: async () => [],
      getDeviceCountsByPlatform: async () => ({ matched: 0, available: 0 }),
      getAverageSessionDuration: async () => 0,
    });
    queueProcessor.start();
    log.info('QueueProcessor started with stub data sources');
  } catch (err: any) {
    log.warn('Session lifecycle wiring failed: ' + err.message);
  }

  // ── Plan 7 routers (Apps + Reservations + Device Management) ───
  try {
    const path = await import('path');
    const { getDbClient, EventBus, WebhookEventTypes } = await import('@xenon/core');
    const { AppRepository } = await import('./apps/AppRepository');
    const { AppInstaller } = await import('./apps/AppInstaller');
    const { createAppRouter } = await import('./routers/app.router');
    const { createAppInstallRouter } = await import('./routers/app-install.router');
    const { ReservationManager } = await import('./reservation/ReservationManager');
    const { createReservationRouter } = await import('./routers/reservation.router');
    const { DeviceBlockManager } = await import('./reservation/DeviceBlockManager');
    const { createDeviceMgmtRouter } = await import('./routers/device-mgmt.router');
    const { WebhookRegistry } = await import('./webhooks/WebhookRegistry');
    const { WebhookDispatcher } = await import('./webhooks/WebhookDispatcher');
    const { WebhookDeliveryLog } = await import('./webhooks/WebhookDeliveryLog');
    const axios = await import('axios');

    const prisma: any = getDbClient();
    const appsPath = process.env.XENON_APPS_PATH ?? path.join(process.cwd(), 'xenon-apps');

    // AppRepository + router
    const appRepo = new AppRepository(prisma, appsPath);
    app.use('/xenon/api/apps', createAppRouter(appRepo));

    // AppInstaller + router
    const nodeLookup = {
      findNodeForDevice: async (udid: string) => {
        for (const node of nodeRegistry.getAll()) {
          if (node.devices.some((d: any) => d.udid === udid)) {
            return { nodeId: node.nodeId, socketId: (node as any).socketId };
          }
        }
        return null;
      },
    };
    const controlProxyAdapter = {
      sendInstallCommand: async (
        socketId: string,
        udid: string,
        _src: string,
        _plat: string,
      ) => {
        log.info(`TODO: forward install command to socket ${socketId} for device ${udid}`);
        return { success: true };
      },
    };
    const installer = new AppInstaller(appRepo, nodeLookup, controlProxyAdapter);
    const hubBaseUrl = `http://localhost:${config.port}`;
    app.use('/xenon/api/control', createAppInstallRouter(installer, hubBaseUrl));

    // ReservationManager + router + sweep
    const reservationManager = new ReservationManager(prisma);
    reservationManager.startSweep();
    app.use('/xenon/api/reservation', createReservationRouter(reservationManager));

    // DeviceBlockManager + router
    const deviceBlockManager = new DeviceBlockManager(prisma);
    app.use('/xenon/api/devices', createDeviceMgmtRouter(deviceBlockManager));

    // Webhook dispatcher subscription to EventBus
    const webhookRegistry = new WebhookRegistry(prisma);
    const deliveryLog = new WebhookDeliveryLog(prisma);
    const httpPost = async (url: string, body: any, headers?: Record<string, string>) => {
      const res = await axios.default.post(url, body, { headers });
      return { status: res.status };
    };
    const dispatcher = new WebhookDispatcher(webhookRegistry, httpPost, deliveryLog);

    // Webhook REST router
    const { createWebhookRouter } = await import('./routers/webhook.router');
    app.use('/xenon/api/webhooks', createWebhookRouter(webhookRegistry, dispatcher));

    const allEvents = Object.values(WebhookEventTypes);
    for (const eventType of allEvents) {
      EventBus.on(eventType as string, (payload: any) => {
        dispatcher.dispatch(eventType as string, payload).catch((err: any) => {
          log.warn(`Webhook dispatch failed for ${eventType}: ${err.message}`);
        });
      });
    }

    log.info(
      `Plan 7 routers mounted; WebhookDispatcher subscribed to ${allEvents.length} event types`,
    );
  } catch (err: any) {
    log.warn('Plan 7 wiring failed: ' + err.message);
  }

  // Control proxy: forwards device control requests to the Node that owns the target device.
  // Uses axios as the default HTTP client. NodeRegistry lookup shim maps UDID → Node address.
  try {
    const axios = await import('axios');
    const { createControlProxyRouter } = await import('./routers/control-proxy');
    const { CONTROL_BASE_PATH } = await import('@xenon/core');

    const controlProxyRouter = createControlProxyRouter({
      nodeRegistry: {
        findNodeByDeviceUdid: (udid: string) => {
          for (const node of nodeRegistry.getAll()) {
            if (node.devices.some((d: any) => d.udid === udid)) {
              return { id: node.nodeId, address: `http://${node.host}:${node.port}` };
            }
          }
          return null;
        },
      },
      httpClient: {
        get: (url: string, config?: any) => axios.default.get(url, config),
        post: (url: string, data?: any, config?: any) => axios.default.post(url, data, config),
      },
    });
    app.use(CONTROL_BASE_PATH, controlProxyRouter);
    log.info('Control proxy mounted at ' + CONTROL_BASE_PATH);
  } catch (err: any) {
    log.warn('Failed to mount control proxy: ' + err.message);
  }

  return server;
}
