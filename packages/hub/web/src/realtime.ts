// Socket.io client wrapper for the /dashboard namespace.
// Single singleton socket; components subscribe via the `useRealtime` hook.

import { useEffect, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { authState, clearApiKeyAndSignalUnauth } from './api';

// Event name constants — must match server DashboardEvents enum.
export const DashboardEvents = {
  SESSION_STARTED: 'session_started',
  SESSION_STOPPED: 'session_stopped',
  SESSION_COMMAND: 'session_command',
  DEVICE_ADDED: 'device_added',
  DEVICE_REMOVED: 'device_removed',
  DEVICE_STATUS_CHANGED: 'device_status_changed',
  NODE_CONNECTED: 'node_connected',
  NODE_DISCONNECTED: 'node_disconnected',
  HEALING_ATTEMPT: 'healing_attempt',
  HEALING_SUCCESS: 'healing_success',
} as const;

export type DashboardEvent = (typeof DashboardEvents)[keyof typeof DashboardEvents];

export interface DashboardEnvelope<T = unknown> {
  event: DashboardEvent;
  payload: T;
  receivedAt: number;
}

// ────────── Singleton client ──────────
let socket: Socket | null = null;
const eventListeners = new Set<(env: DashboardEnvelope) => void>();
const statusListeners = new Set<(connected: boolean) => void>();

function ensureSocket(): Socket {
  if (socket) return socket;
  // Vite dev serves dashboard from :5173, Hub WebSocket from :4723.
  // In production, same origin on /xenon/. Let socket.io-client default to
  // `window.location.origin` which works both in prod and via the dev proxy.
  // A cookie session authenticates the handshake with its cookie (same origin); only key sign-in
  // hands a secret to the socket.
  const { mode, apiKey } = authState();
  socket = io('/dashboard', {
    transports: ['websocket', 'polling'],
    reconnectionDelay: 1000,
    reconnectionDelayMax: 15000,
    reconnectionAttempts: Infinity,
    auth: mode === 'key' && apiKey ? { key: apiKey } : {},
  });

  let connectedAt = 0;
  socket.on('connect', () => {
    connectedAt = Date.now();
    statusListeners.forEach((l) => l(true));
  });
  socket.on('disconnect', (reason: string) => {
    statusListeners.forEach((l) => l(false));
    // The Hub closed this socket on purpose: its credential stopped resolving (signed out, key
    // revoked, session expired) or the organisation changed in another tab. Socket.io does not
    // reconnect by itself then; reloading re-checks the sign-in and shows the right organisation.
    // Only after a socket that stayed up a while, so a refusal at once cannot loop.
    if (reason === 'io server disconnect' && Date.now() - connectedAt > 5_000) {
      window.location.reload();
    }
  });
  socket.on('connect_error', (err: Error) => {
    // Clears the stored key only under key sign-in; a cookie session just returns to the form.
    if (err?.message === 'UNAUTHORIZED') clearApiKeyAndSignalUnauth();
  });

  // Forward every known event into the shared stream.
  for (const evt of Object.values(DashboardEvents) as DashboardEvent[]) {
    socket.on(evt, (payload: unknown) => {
      const env: DashboardEnvelope = { event: evt, payload, receivedAt: Date.now() };
      eventListeners.forEach((l) => l(env));
    });
  }

  return socket;
}

// ────────── Hook: connection status + subscribe ──────────
export interface UseRealtimeResult {
  connected: boolean;
  subscribe: (listener: (env: DashboardEnvelope) => void) => () => void;
}

export function useRealtime(): UseRealtimeResult {
  const [connected, setConnected] = useState(() => socket?.connected ?? false);

  useEffect(() => {
    ensureSocket();
    setConnected(socket?.connected ?? false);
    const onStatus = (c: boolean) => setConnected(c);
    statusListeners.add(onStatus);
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

// ────────── Hook: subscribe to a specific event ──────────
export function useDashboardEvent<T = unknown>(
  event: DashboardEvent,
  handler: (payload: T) => void,
): void {
  useEffect(() => {
    ensureSocket();
    const l = (env: DashboardEnvelope) => {
      if (env.event === event) handler(env.payload as T);
    };
    eventListeners.add(l);
    return () => {
      eventListeners.delete(l);
    };
  }, [event, handler]);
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
