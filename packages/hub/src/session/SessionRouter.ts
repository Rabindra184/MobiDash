import { randomUUID }      from 'crypto';
import { createLogger, HubEvents, injectTraceContext, EventBus, WebhookEventTypes } from '@xenon/core';
import type { AllocatePayload }    from '@xenon/core';
import type { DeviceAllocator }    from '../allocation/DeviceAllocator';

const log = createLogger('SessionRouter');

interface SessionRouterDeps {
  allocator:    DeviceAllocator;
  emitToNode:   (socketId: string, event: string, payload: unknown) => void;
  sessionTtlMs: number;
}

export interface CreateSessionResult {
  sessionId: string;
  status:    'ALLOCATED' | 'QUEUED';
  nodeUrl?:  string;
}

export class SessionRouter {
  constructor(private readonly deps: SessionRouterDeps) {}

  async create(
    capabilities: Record<string, unknown>,
    traceId:      string
  ): Promise<CreateSessionResult> {
    const sessionId = randomUUID();

    const result = await this.deps.allocator.allocate(sessionId, capabilities);

    if (!result.allocated || !result.device || !result.nodeSocketId) {
      log.info(`Session ${sessionId} queued — no device available`);
      return { sessionId, status: 'QUEUED' };
    }

    const payload: AllocatePayload = {
      sessionId,
      deviceUdid:   result.device.udid,
      capabilities,
      traceId,
      traceContext: injectTraceContext(),
    };

    this.deps.emitToNode(result.nodeSocketId, HubEvents.ALLOCATE, payload);
    EventBus.emit(WebhookEventTypes.SESSION_START, {
      sessionId,
      udid:         result.device.udid,
      platform:     result.device.platform,
      nodeSocketId: result.nodeSocketId,
    });
    log.info(`Session ${sessionId} allocated to device ${result.device.udid}`);

    return { sessionId, status: 'ALLOCATED' };
  }
}
