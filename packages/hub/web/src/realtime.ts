// The dashboard's live events: one `GET /v1/events` stream (docs/adr/0040) for the whole page,
// followed by liveEvents.ts; components subscribe through `useRealtime`. `connected` is that
// stream's state; `state` also tells a stream this caller may not watch (`forbidden`).

import { useCallback, useEffect, useState } from 'react';
import { ACCESS_CHANGED_EVENT, clearApiKeyAndSignalUnauth, hubFetch } from './api';
import {
  dashboardEventOf,
  followLiveEvents,
  type DashboardEventName,
  type LiveEventsHandle,
  type LiveState,
} from './liveEvents';

export type { LiveState } from './liveEvents';
export { DashboardEvents } from './liveEvents';

export type DashboardEvent = DashboardEventName;

export interface DashboardEnvelope<T = unknown> {
  event: DashboardEvent;
  payload: T;
  receivedAt: number;
}

const eventListeners = new Set<(env: DashboardEnvelope) => void>();
const statusListeners = new Set<(state: LiveState) => void>();
let live: LiveEventsHandle | null = null;

function emit(event: DashboardEvent, payload: unknown) {
  const env: DashboardEnvelope = { event, payload, receivedAt: Date.now() };
  eventListeners.forEach((l) => l(env));
}

function toDashboard(e: any): void {
  const mapped = dashboardEventOf(e);
  if (mapped) emit(mapped.event, mapped.payload);
}

/** Follow `/v1/events` for as long as the page lives. */
function ensureLive(): LiveEventsHandle {
  if (live) return live;
  live = followLiveEvents({
    open: () => hubFetch('/v1/events', { headers: { Accept: 'application/x-ndjson' } }),
    onEvent: toDashboard,
    onStatus: (state) => statusListeners.forEach((l) => l(state)),
    // Clears the stored key only under key sign-in; a cookie session just returns to the form.
    onUnauthorized: clearApiKeyAndSignalUnauth,
    // Signed out, key revoked or the organisation changed in another tab: reloading re-checks
    // the sign-in and shows the right organisation.
    onEndedByHub: () => window.location.reload(),
    // Same caller, other permissions: the sign-in gate reads them again; the page stays put.
    onAccessChanged: () => window.dispatchEvent(new Event(ACCESS_CHANGED_EVENT)),
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (t) => window.clearTimeout(t as number),
    now: () => Date.now(),
  });
  return live;
}

// ────────── Hook: connection status + subscribe ──────────
export interface UseRealtimeResult {
  connected: boolean;
  state: LiveState;
  subscribe: (listener: (env: DashboardEnvelope) => void) => () => void;
}

export function useRealtime(): UseRealtimeResult {
  const [state, setState] = useState<LiveState>(() => live?.state() ?? 'offline');

  useEffect(() => {
    statusListeners.add(setState);
    setState(ensureLive().state());
    return () => {
      statusListeners.delete(setState);
    };
  }, []);

  // Stable, so a component's effect that subscribes does not subscribe again on every render.
  const subscribe = useCallback((listener: (env: DashboardEnvelope) => void) => {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }, []);

  return { connected: state === 'connected', state, subscribe };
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
