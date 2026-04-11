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

  const buildService = new BuildService();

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
