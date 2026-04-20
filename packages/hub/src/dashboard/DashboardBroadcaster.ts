// packages/hub/src/dashboard/DashboardBroadcaster.ts
import { Server as SocketIOServer } from 'socket.io';

export enum DashboardEvents {
  SESSION_STARTED = 'session_started',
  SESSION_STOPPED = 'session_stopped',
  SESSION_COMMAND = 'session_command',
  DEVICE_ADDED = 'device_added',
  DEVICE_REMOVED = 'device_removed',
  DEVICE_STATUS_CHANGED = 'device_status_changed',
  NODE_CONNECTED = 'node_connected',
  NODE_DISCONNECTED = 'node_disconnected',
  HEALING_ATTEMPT = 'healing_attempt',
  HEALING_SUCCESS = 'healing_success',
}

const DASHBOARD_ROOM = 'dashboard';

export class DashboardBroadcaster {
  constructor(private io: SocketIOServer) {}

  private emit(event: DashboardEvents, data: any): void {
    // Browsers connect to the /dashboard namespace and auto-join the 'dashboard'
    // room on connection; we must emit into that namespace explicitly.
    this.io.of('/dashboard').to(DASHBOARD_ROOM).emit(event, data);
  }

  // --- Session events ---

  emitSessionStarted(data: Record<string, any>): void {
    this.emit(DashboardEvents.SESSION_STARTED, data);
  }

  emitSessionStopped(data: { id: string; status: string; failure_reason?: string }): void {
    this.emit(DashboardEvents.SESSION_STOPPED, data);
  }

  emitSessionCommand(data: Record<string, any>): void {
    this.emit(DashboardEvents.SESSION_COMMAND, data);
  }

  // --- Device events ---

  emitDeviceAdded(data: { udid: string; platform: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_ADDED, data);
  }

  emitDeviceRemoved(data: { udid: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_REMOVED, data);
  }

  emitDeviceStatusChanged(data: { udid: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_STATUS_CHANGED, data);
  }

  // --- Node events ---

  emitNodeConnected(data: { host: string; [key: string]: any }): void {
    this.emit(DashboardEvents.NODE_CONNECTED, data);
  }

  emitNodeDisconnected(data: { host: string; [key: string]: any }): void {
    this.emit(DashboardEvents.NODE_DISCONNECTED, data);
  }

  // --- Healing events ---

  emitHealingAttempt(data: {
    session_id: string;
    selector: string;
    tier: number;
    [key: string]: any;
  }): void {
    this.emit(DashboardEvents.HEALING_ATTEMPT, data);
  }

  emitHealingSuccess(data: {
    session_id: string;
    original_selector: string;
    healed_selector: string;
    confidence: number;
    tier: number;
    [key: string]: any;
  }): void {
    this.emit(DashboardEvents.HEALING_SUCCESS, data);
  }
}
