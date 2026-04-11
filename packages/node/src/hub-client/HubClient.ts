import { io, Socket }      from 'socket.io-client';
import { NodeEvents, createLogger, createLinkedSpan } from '@xenon/core';
import type { RegisterPayload, HeartbeatPayload, DeviceUpdatePayload } from '@xenon/core';

const log = createLogger('HubClient');

interface HubClientOptions {
  hubUrl:    string;
  nodeToken: string;
  nodeId:    string;
  host:      string;
  port:      number;
}

interface QueuedEvent {
  event:   string;
  payload: unknown;
}

export class HubClient {
  private socket:         Socket | null = null;
  private connected:      boolean       = false;
  private readonly outboundQueue: QueuedEvent[] = [];
  private readonly handlers: Map<string, (payload: unknown) => void> = new Map();

  constructor(private readonly opts: HubClientOptions) {}

  connect(): void {
    this.socket = io(`${this.opts.hubUrl}/nodes`, {
      auth:                  { token: this.opts.nodeToken },
      reconnectionDelay:     1_000,
      reconnectionDelayMax:  30_000,
      reconnectionAttempts:  Infinity,
    });

    this.socket.on('connect', () => {
      this.connected = true;
      log.info(`Connected to Hub at ${this.opts.hubUrl}`);
      this.register();
      this.flushQueue();
    });

    this.socket.on('disconnect', (reason) => {
      this.connected = false;
      log.warn(`Disconnected from Hub: ${reason}`);
    });

    this.socket.on('connect_error', (err) => {
      log.error(`Hub connection error: ${err.message}`);
    });

    for (const [event, handler] of this.handlers) {
      this.socket.on(event, handler);
    }
  }

  disconnect(): void {
    this.socket?.disconnect();
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  send(event: string, payload: unknown): void {
    if (this.connected && this.socket) {
      this.socket.emit(event, payload);
    } else {
      this.outboundQueue.push({ event, payload });
    }
  }

  on(event: string, handler: (payload: any) => void): void {
    this.handlers.set(event, handler);
    if (this.socket) {
      this.socket.on(event, handler);
    }
  }

  sendHeartbeat(deviceCount: number): void {
    const payload: HeartbeatPayload = {
      nodeId:      this.opts.nodeId,
      timestamp:   Date.now(),
      deviceCount,
    };
    this.send(NodeEvents.HEARTBEAT, payload);
  }

  sendDeviceUpdate(devices: DeviceUpdatePayload['devices']): void {
    this.send(NodeEvents.DEVICE_UPDATE, { nodeId: this.opts.nodeId, devices });
  }

  private register(): void {
    const payload: RegisterPayload = {
      nodeId:  this.opts.nodeId,
      host:    this.opts.host,
      port:    this.opts.port,
      devices: [],
    };
    this.send(NodeEvents.REGISTER, payload);
  }

  private flushQueue(): void {
    while (this.outboundQueue.length > 0) {
      const item = this.outboundQueue.shift()!;
      this.socket?.emit(item.event, item.payload);
    }
  }

  /**
   * Helper: create an OpenTelemetry span linked to a carrier from an ALLOCATE payload.
   * Consumers can call this to continue a Hub-originated trace on the Node side.
   */
  createAllocationSpan(name: string, carrier: Record<string, string> | undefined) {
    return createLinkedSpan(name, carrier ?? {});
  }
}
