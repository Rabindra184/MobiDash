// packages/hub/src/dashboard/DashboardBroadcaster.ts
import type { Server as SocketIOServer, Socket } from 'socket.io';

export enum DashboardEvents {
  SESSION_STARTED = 'session_started',
  SESSION_STOPPED = 'session_stopped',
  SESSION_COMMAND = 'session_command',
  DEVICE_ADDED = 'device_added',
  DEVICE_REMOVED = 'device_removed',
  DEVICE_STATUS_CHANGED = 'device_status_changed',
  NODE_CONNECTED = 'node_connected',
  NODE_DISCONNECTED = 'node_disconnected',
  NODE_DEAD = 'node:dead',
  HEALING_ATTEMPT = 'healing_attempt',
  HEALING_SUCCESS = 'healing_success',
}

/** The room every dashboard socket of one organisation lives in. */
export function orgRoom(orgId: string): string {
  return `org:${orgId}`;
}

/** Connection handler for `/dashboard`: join the room of the socket's own organisation. */
export function joinOrgRoom(socket: Socket): void {
  // Fail closed: a socket without a principal never joins any room.
  const orgId: string | undefined = socket.data.principal?.orgId;
  if (!orgId) {
    socket.disconnect(true);
    return;
  }
  socket.join(orgRoom(orgId));
}

export class DashboardBroadcaster {
  constructor(private io: SocketIOServer) {}

  private emit(orgId: string, event: DashboardEvents, data: any): void {
    // Browsers connect to the /dashboard namespace and join their organisation's room on
    // connection; we must emit into that namespace explicitly.
    this.io.of('/dashboard').to(orgRoom(orgId)).emit(event, data);
  }

  // --- Session events ---

  emitSessionStarted(orgId: string, data: Record<string, any>): void {
    this.emit(orgId, DashboardEvents.SESSION_STARTED, data);
  }

  emitSessionStopped(
    orgId: string,
    data: { id: string; status: string; failure_reason?: string },
  ): void {
    this.emit(orgId, DashboardEvents.SESSION_STOPPED, data);
  }

  emitSessionCommand(orgId: string, data: Record<string, any>): void {
    this.emit(orgId, DashboardEvents.SESSION_COMMAND, data);
  }

  // --- Device events ---

  emitDeviceAdded(
    orgId: string,
    data: { udid: string; platform: string; [key: string]: any },
  ): void {
    this.emit(orgId, DashboardEvents.DEVICE_ADDED, data);
  }

  emitDeviceRemoved(orgId: string, data: { udid: string; [key: string]: any }): void {
    this.emit(orgId, DashboardEvents.DEVICE_REMOVED, data);
  }

  emitDeviceStatusChanged(orgId: string, data: { udid: string; [key: string]: any }): void {
    this.emit(orgId, DashboardEvents.DEVICE_STATUS_CHANGED, data);
  }

  // --- Node events ---

  emitNodeConnected(orgId: string, data: { host: string; [key: string]: any }): void {
    this.emit(orgId, DashboardEvents.NODE_CONNECTED, data);
  }

  emitNodeDisconnected(orgId: string, data: { host: string; [key: string]: any }): void {
    this.emit(orgId, DashboardEvents.NODE_DISCONNECTED, data);
  }

  emitNodeDead(orgId: string, data: { nodeId: string; host: string }): void {
    this.emit(orgId, DashboardEvents.NODE_DEAD, data);
  }

  // --- Healing events ---

  emitHealingAttempt(
    orgId: string,
    data: {
      session_id: string;
      selector: string;
      tier: number;
      [key: string]: any;
    },
  ): void {
    this.emit(orgId, DashboardEvents.HEALING_ATTEMPT, data);
  }

  emitHealingSuccess(
    orgId: string,
    data: {
      session_id: string;
      original_selector: string;
      healed_selector: string;
      confidence: number;
      tier: number;
      [key: string]: any;
    },
  ): void {
    this.emit(orgId, DashboardEvents.HEALING_SUCCESS, data);
  }
}
