import { EventEmitter } from 'events';
import { createLogger, EventBus, WebhookEventTypes } from '@xenon/core';
import { metrics } from '@opentelemetry/api';
import type { NodeRecord } from './NodeRecord';
import type { RegisterPayload, DeviceInfo } from '@xenon/core';

const log = createLogger('NodeRegistry');

const meter = metrics.getMeter('xenon-hub');
const nodeCountGauge = meter.createObservableGauge('node.count', {
  description: 'Number of live registered nodes',
});

let callbackRegistered = false;

interface NodeRegistryOptions {
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
}

export class NodeRegistry extends EventEmitter {
  private readonly nodes: Map<string, NodeRecord> = new Map();
  private timer: NodeJS.Timeout | null = null;
  private readonly opts: NodeRegistryOptions;

  constructor(opts: Partial<NodeRegistryOptions> = {}) {
    super();
    this.opts = {
      heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 5_000,
      heartbeatTimeoutMs: opts.heartbeatTimeoutMs ?? 15_000,
    };
    if (!callbackRegistered) {
      callbackRegistered = true;
      nodeCountGauge.addCallback((result) => {
        result.observe(this.nodes.size, { status: 'live' });
      });
    }
  }

  start(): void {
    this.timer = setInterval(() => this.checkHeartbeats(), this.opts.heartbeatIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  register(socketId: string, payload: RegisterPayload): NodeRecord {
    const record: NodeRecord = {
      nodeId: payload.nodeId,
      host: payload.host,
      port: payload.port,
      socketId,
      lastHeartbeat: Date.now(),
      connectedAt: Date.now(),
      devices: payload.devices,
      isDead: false,
    };
    this.nodes.set(socketId, record);
    log.info(`Node registered: ${payload.nodeId} @ ${payload.host}:${payload.port}`);
    EventBus.emit(WebhookEventTypes.NODE_REGISTER, {
      nodeId: payload.nodeId,
      host: payload.host,
      deviceCount: payload.devices.length,
    });
    for (const dev of payload.devices) {
      EventBus.emit(WebhookEventTypes.DEVICE_ONLINE, {
        udid: dev.udid,
        platform: dev.platform,
        nodeId: payload.nodeId,
      });
    }
    return record;
  }

  heartbeat(socketId: string): void {
    const node = this.nodes.get(socketId);
    if (node) {
      node.lastHeartbeat = Date.now();
    }
  }

  updateDevices(socketId: string, devices: DeviceInfo[]): void {
    const node = this.nodes.get(socketId);
    if (!node) return;
    const prev = new Set(node.devices.map((d) => d.udid));
    const next = new Set(devices.map((d) => d.udid));
    for (const d of devices) {
      if (!prev.has(d.udid)) {
        EventBus.emit(WebhookEventTypes.DEVICE_ONLINE, {
          udid: d.udid,
          platform: d.platform,
          nodeId: node.nodeId,
        });
      }
    }
    for (const d of node.devices) {
      if (!next.has(d.udid)) {
        EventBus.emit(WebhookEventTypes.DEVICE_OFFLINE, {
          udid: d.udid,
          platform: d.platform,
          nodeId: node.nodeId,
        });
      }
    }
    node.devices = devices;
  }

  remove(socketId: string): void {
    const node = this.nodes.get(socketId);
    if (!node) return;
    for (const dev of node.devices) {
      EventBus.emit(WebhookEventTypes.DEVICE_OFFLINE, {
        udid: dev.udid,
        platform: dev.platform,
        nodeId: node.nodeId,
      });
    }
    this.nodes.delete(socketId);
  }

  getNode(socketId: string): NodeRecord | null {
    return this.nodes.get(socketId) ?? null;
  }

  getAll(): NodeRecord[] {
    return Array.from(this.nodes.values());
  }

  private checkHeartbeats(): void {
    const now = Date.now();
    for (const [socketId, node] of this.nodes) {
      if (node.isDead) continue;
      const elapsed = now - node.lastHeartbeat;
      if (elapsed >= this.opts.heartbeatTimeoutMs) {
        node.isDead = true;
        log.warn(`Node dead: ${node.nodeId} (no heartbeat for ${elapsed}ms)`);
        this.emit('node:dead', node);
        EventBus.emit(WebhookEventTypes.NODE_DEAD, {
          nodeId: node.nodeId,
          host: node.host,
          missedHeartbeats: Math.floor(elapsed / this.opts.heartbeatIntervalMs),
        });
        for (const dev of node.devices) {
          EventBus.emit(WebhookEventTypes.DEVICE_OFFLINE, {
            udid: dev.udid,
            platform: dev.platform,
            nodeId: node.nodeId,
          });
        }
        this.nodes.delete(socketId);
      }
    }
  }
}
