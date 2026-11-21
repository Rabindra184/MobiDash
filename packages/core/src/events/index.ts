export const NodeEvents = {
  REGISTER: 'node:register',
  HEARTBEAT: 'node:heartbeat',
  DEVICE_UPDATE: 'node:device_update',
  SESSION_STARTED: 'node:session_started',
  SESSION_ENDED: 'node:session_ended',
  INSTALL_RESULT: 'node:install_result',
  LEARNING: 'node:learning',
  VIDEO_RECORDED: 'node:video_recorded',
} as const;

export const HubEvents = {
  ALLOCATE: 'hub:allocate',
  RELEASE: 'hub:release',
  NODE_ACK: 'hub:node_ack',
  NODE_REJECTED: 'hub:node_rejected',
  INSTALL_APP: 'hub:install_app',
} as const;

export type NodeEvent = (typeof NodeEvents)[keyof typeof NodeEvents];
export type HubEvent = (typeof HubEvents)[keyof typeof HubEvents];

export interface DeviceInfo {
  udid: string;
  platform: 'ANDROID' | 'IOS';
  version: string;
  name: string;
  status: 'FREE' | 'BUSY' | 'OFFLINE' | 'BLOCKED';
}

export interface RegisterPayload {
  nodeId: string;
  host: string;
  port: number;
  devices: DeviceInfo[];
}

export interface HeartbeatPayload {
  nodeId: string;
  timestamp: number;
  deviceCount: number;
}

export interface DeviceUpdatePayload {
  nodeId: string;
  devices: DeviceInfo[];
}

export interface AllocatePayload {
  sessionId: string;
  deviceUdid: string;
  capabilities: Record<string, unknown>;
  traceId: string;
  traceContext?: Record<string, string>; // W3C TraceContext headers from Hub
}

export interface SessionStartedPayload {
  sessionId: string;
  appiumSessionId: string;
  appiumUrl: string;
}

export interface SessionEndedPayload {
  sessionId: string;
  status: 'PASSED' | 'FAILED';
  reason?: string;
}

export interface ReleasePayload {
  sessionId: string;
  deviceUdid: string;
}

export interface InstallAppPayload {
  installId: string;
  udid: string;
  appSource: string; // local filepath or download URL
  platform: 'android' | 'ios';
}

export interface InstallResultPayload {
  installId: string;
  udid: string;
  success: boolean;
  message?: string;
}

export interface LearningAttribute {
  name: string;
  value: string;
}

export interface LearningPayload {
  sessionId: string;
  strategy: string;
  selector: string;
  nodeName?: string;
  attributes: LearningAttribute[];
}

export interface VideoRecordedPayload {
  sessionId: string;
  /** Absolute path to the MP4 file on the Node host. */
  path: string;
  sizeBytes?: number;
  durationMs?: number;
}

import { EventEmitter } from 'events';

export const WebhookEventTypes = {
  SESSION_START: 'session.start',
  SESSION_END: 'session.end',
  SESSION_FAIL: 'session.fail',
  DEVICE_ONLINE: 'device.online',
  DEVICE_OFFLINE: 'device.offline',
  NODE_REGISTER: 'node.register',
  NODE_DEAD: 'node.dead',
} as const;

export type WebhookEventType = (typeof WebhookEventTypes)[keyof typeof WebhookEventTypes];

/**
 * Payload of a webhook-triggering event. `orgId` names the owning organisation; emitters that
 * know it set it, and the dispatcher treats an event without one as the default organisation.
 */
export interface WebhookEventPayload {
  orgId?: string;
  [key: string]: any;
}

/**
 * Global in-process event bus for emitting webhook-triggering events.
 * Any module can import this and call `.emit(WebhookEventTypes.X, payload)`.
 * The Hub wires `WebhookDispatcher` to subscribe to all WebhookEventTypes.
 */
class XenonEventBus extends EventEmitter {}
export const EventBus = new XenonEventBus();
// Raise default max listeners to avoid "possible memory leak" warnings
EventBus.setMaxListeners(50);
