// The dashboard's live events: one `GET /v1/events` stream (docs/adr/0040) for the whole page,
// followed by liveEvents.ts; components subscribe through `useRealtime`. `connected` is that
// stream's state.

import { useEffect, useState } from 'react';
import { clearApiKeyAndSignalUnauth, hubFetch } from './api';
import { followLiveEvents, type LiveEventsHandle } from './liveEvents';

// The names the views read; the stream's own event types are mapped onto them below.
export const DashboardEvents = {
  SESSION_STARTED: 'session_started',
  SESSION_STOPPED: 'session_stopped',
  DEVICE_ADDED: 'device_added',
  DEVICE_REMOVED: 'device_removed',
  DEVICE_STATUS_CHANGED: 'device_status_changed',
  NODE_CONNECTED: 'node_connected',
  NODE_DISCONNECTED: 'node_disconnected',
} as const;

export type DashboardEvent = (typeof DashboardEvents)[keyof typeof DashboardEvents];

export interface DashboardEnvelope<T = unknown> {
  event: DashboardEvent;
  payload: T;
  receivedAt: number;
}

const eventListeners = new Set<(env: DashboardEnvelope) => void>();
const statusListeners = new Set<(connected: boolean) => void>();
let live: LiveEventsHandle | null = null;

function emit(event: DashboardEvent, payload: unknown) {
  const env: DashboardEnvelope = { event, payload, receivedAt: Date.now() };
  eventListeners.forEach((l) => l(env));
}

function toDashboard(e: any): void {
  if (e?.type === 'device.state') {
    if (e.kind === 'connection' && e.to === 'CONNECTED') {
      emit(DashboardEvents.DEVICE_ADDED, { udid: e.udid, platform: e.platform, host: e.host });
    } else if (e.kind === 'connection' && e.to === 'DISCONNECTED') {
      emit(DashboardEvents.DEVICE_REMOVED, { udid: e.udid, host: e.host });
    } else if (e.kind === 'lifecycle') {
      emit(DashboardEvents.DEVICE_STATUS_CHANGED, { udid: e.udid, status: e.to });
    }
  } else if (e?.type === 'session.started') {
    emit(DashboardEvents.SESSION_STARTED, {
      id: e.sessionId,
      device_name: e.deviceName,
      deviceUdid: e.udid,
      build_name: e.build ?? '',
    });
  } else if (e?.type === 'node.online') {
    emit(DashboardEvents.NODE_CONNECTED, { nodeId: e.node?.id, name: e.node?.name });
  } else if (e?.type === 'node.offline') {
    emit(DashboardEvents.NODE_DISCONNECTED, { nodeId: e.node?.id, name: e.node?.name });
  } else if (e?.type === 'session.ended') {
    emit(DashboardEvents.SESSION_STOPPED, {
      id: e.sessionId,
      status: e.status,
      failure_reason: e.failureReason ?? '',
    });
  }
}

/** Follow `/v1/events` for as long as the page lives. */
function ensureLive(): LiveEventsHandle {
  if (live) return live;
  live = followLiveEvents({
    open: () => hubFetch('/v1/events', { headers: { Accept: 'application/x-ndjson' } }),
    onEvent: toDashboard,
    onStatus: (c) => statusListeners.forEach((l) => l(c)),
    // Clears the stored key only under key sign-in; a cookie session just returns to the form.
    onUnauthorized: clearApiKeyAndSignalUnauth,
    // Signed out, key revoked or the organisation changed in another tab: reloading re-checks
    // the sign-in and shows the right organisation.
    onEndedByHub: () => window.location.reload(),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (t) => window.clearTimeout(t as number),
    now: () => Date.now(),
  });
  return live;
}

// ────────── Hook: connection status + subscribe ──────────
export interface UseRealtimeResult {
  connected: boolean;
  subscribe: (listener: (env: DashboardEnvelope) => void) => () => void;
}

export function useRealtime(): UseRealtimeResult {
  const [connected, setConnected] = useState(() => live?.connected() ?? false);

  useEffect(() => {
    const onStatus = (c: boolean) => setConnected(c);
    statusListeners.add(onStatus);
    setConnected(ensureLive().connected());
    return () => {
      statusListeners.delete(onStatus);
    };
  }, []);

  return {
    connected,
    subscribe: (listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  };
}

// ────────── Ring buffer of recent events (for Activity feed) ──────────
export function useEventStream(maxItems = 80): { events: DashboardEnvelope[]; connected: boolean } {
  const [events, setEvents] = useState<DashboardEnvelope[]>([]);
  const { connected, subscribe } = useRealtime();

  useEffect(() => {
    return subscribe((env) => {
      setEvents((prev) => [env, ...prev].slice(0, maxItems));
    });
  }, [subscribe, maxItems]);

  return { events, connected };
}
