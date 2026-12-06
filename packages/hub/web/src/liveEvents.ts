// Following `GET /v1/events` (docs/adr/0040), the NDJSON stream of the organisation's device,
// session, Node and heal events, and mapping them onto the names the dashboard's views read. No React, no browser globals beyond TextDecoder and no `./api`, so the
// connection rules can be tested on their own (test/dashboard/web-live-events.spec.ts).

import { reconnectDelayMs } from './reconnect';

/** What the follower reads of a `fetch` response. */
export interface StreamResponse {
  status: number;
  ok: boolean;
  body: { getReader(): StreamReader } | null;
}

export interface StreamReader {
  read(): Promise<{ value?: Uint8Array; done: boolean }>;
  cancel(): Promise<void>;
}

/**
 * `connected` while a stream the Hub accepted is open; `offline` while it is being retried;
 * `forbidden` when the Hub refuses this caller the stream (403, 404) and nothing is retried.
 */
export type LiveState = 'connected' | 'offline' | 'forbidden';

export interface LiveEventsDeps {
  /** Opens the stream (`GET /v1/events` with the current credential). */
  open: () => Promise<StreamResponse>;
  /** Each event line, without the stream's own `hello`, `ping` and `ended` lines. */
  onEvent: (event: any) => void;
  /** Each change of state. */
  onStatus: (state: LiveState) => void;
  /** The Hub no longer accepts the credential (401): nothing is retried. */
  onUnauthorized: () => void;
  /**
   * The Hub ended a stream that had been up a while because the credential stopped allowing it
   * (signed out, key revoked, organisation changed in another tab).
   */
  onEndedByHub: () => void;
  /**
   * The Hub ended the stream because the caller's role, team or scopes changed: the follower
   * reconnects at once, and the page reads who it is again rather than reloading.
   */
  onAccessChanged: () => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
}

/** The Hub pings every 15 s: this long without a byte and the connection is gone. */
export const IDLE_MS = 40_000;
/** A stream refused at once is not a reason to reload; one that ran this long is. */
const SETTLED_MS = 5_000;
const ENDED_FOR_CREDENTIAL = 'no longer allowed to watch';
const ENDED_ACCESS_CHANGED = 'access changed';

export interface LiveEventsHandle {
  connected(): boolean;
  state(): LiveState;
  stop(): void;
}

export function followLiveEvents(deps: LiveEventsDeps): LiveEventsHandle {
  let state: LiveState = 'offline';
  let stopped = false;
  let failures = 0;
  let reader: StreamReader | null = null;
  let retry: unknown = null;
  let watchdog: unknown = null;

  const setStatus = (next: LiveState) => {
    if (next === state) return;
    state = next;
    deps.onStatus(next);
  };

  const clearWatchdog = () => {
    if (watchdog !== null) deps.clearTimer(watchdog);
    watchdog = null;
  };

  const armWatchdog = (r: StreamReader) => {
    clearWatchdog();
    watchdog = deps.setTimer(() => {
      watchdog = null;
      void r.cancel().catch(() => undefined);
    }, IDLE_MS);
  };

  const later = () => {
    setStatus('offline');
    if (stopped) return;
    retry = deps.setTimer(() => {
      retry = null;
      void run();
    }, reconnectDelayMs(failures++));
  };

  const run = async (): Promise<void> => {
    if (stopped) return;
    let res: StreamResponse;
    try {
      res = await deps.open();
    } catch {
      later();
      return;
    }
    if (stopped) return;
    if (res.status === 401) {
      setStatus('offline');
      deps.onUnauthorized();
      return;
    }
    // Not this caller's to watch (no `devices:read`), or no stream on this Hub: asking again
    // would get the same answer.
    if (res.status === 403 || res.status === 404) {
      setStatus('forbidden');
      return;
    }
    if (!res.ok || !res.body) {
      later();
      return;
    }
    const r = res.body.getReader();
    reader = r;
    const openedAt = deps.now();
    setStatus('connected');
    armWatchdog(r);
    const decoder = new TextDecoder();
    let buffered = '';
    let endedForCredential = false;
    let accessChanged = false;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        armWatchdog(r);
        buffered += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          let event: any;
          try {
            event = JSON.parse(line);
          } catch {
            continue; // not a JSON line
          }
          // The hello comes at once; a ping or an event shows the stream really carries data,
          // so the back-off starts over. A Hub that accepts and drops at once keeps backing off.
          if (event?.type !== 'hello') failures = 0;
          if (event?.type === 'hello' || event?.type === 'ping') continue;
          if (event?.type === 'ended') {
            endedForCredential = event.reason === ENDED_FOR_CREDENTIAL;
            accessChanged = event.reason === ENDED_ACCESS_CHANGED;
            continue;
          }
          deps.onEvent(event);
        }
      }
    } catch {
      /* the stream dropped */
    }
    clearWatchdog();
    reader = null;
    if (stopped) return;
    if (deps.now() - openedAt > SETTLED_MS) failures = 0;
    if (accessChanged) {
      // Not a failure: reconnect straight away with what the caller may do now.
      failures = 0;
      deps.onAccessChanged();
      later();
      return;
    }
    if (endedForCredential && deps.now() - openedAt > SETTLED_MS) {
      setStatus('offline');
      deps.onEndedByHub();
      return;
    }
    later();
  };

  void run();

  return {
    connected: () => state === 'connected',
    state: () => state,
    stop: () => {
      stopped = true;
      if (retry !== null) deps.clearTimer(retry);
      retry = null;
      clearWatchdog();
      void reader?.cancel().catch(() => undefined);
      setStatus('offline');
    },
  };
}

// The names the views read; `dashboardEventOf` maps the stream's own event types onto them. Here,
// not in realtime.ts, so the mapping can be tested without React (web-live-events.spec.ts).
export const DashboardEvents = {
  SESSION_STARTED: 'session_started',
  SESSION_STOPPED: 'session_stopped',
  DEVICE_ADDED: 'device_added',
  DEVICE_REMOVED: 'device_removed',
  DEVICE_STATUS_CHANGED: 'device_status_changed',
  NODE_CONNECTED: 'node_connected',
  NODE_DISCONNECTED: 'node_disconnected',
  SESSION_HEALED: 'session_healed',
  /** A booking started, waited, was missed, ended or was cancelled (XEN-132). */
  BOOKING_CHANGED: 'booking_changed',
} as const;

export type DashboardEventName = (typeof DashboardEvents)[keyof typeof DashboardEvents];

const mapped = (event: DashboardEventName, payload: unknown) => ({ event, payload });

/** A manual session (take control) has no result; an older Hub sends no origin: a test run. */
const originOf = (e: any): 'test' | 'manual' => (e?.origin === 'manual' ? 'manual' : 'test');

/** The stream's event as the dashboard's name and payload, or null for one the views ignore. */
export function dashboardEventOf(e: any): { event: DashboardEventName; payload: unknown } | null {
  if (e?.type === 'device.state') {
    if (e.kind === 'connection' && e.to === 'CONNECTED') {
      return mapped(DashboardEvents.DEVICE_ADDED, {
        udid: e.udid,
        platform: e.platform,
        host: e.host,
      });
    } else if (e.kind === 'connection' && e.to === 'DISCONNECTED') {
      return mapped(DashboardEvents.DEVICE_REMOVED, { udid: e.udid, host: e.host });
    } else if (e.kind === 'lifecycle') {
      return mapped(DashboardEvents.DEVICE_STATUS_CHANGED, { udid: e.udid, status: e.to });
    }
  } else if (e?.type === 'session.started') {
    return mapped(DashboardEvents.SESSION_STARTED, {
      id: e.sessionId,
      device_name: e.deviceName,
      deviceUdid: e.udid,
      build_name: e.build ?? '',
      origin: originOf(e),
    });
  } else if (e?.type === 'node.online') {
    return mapped(DashboardEvents.NODE_CONNECTED, { nodeId: e.node?.id, name: e.node?.name });
  } else if (e?.type === 'node.offline') {
    return mapped(DashboardEvents.NODE_DISCONNECTED, { nodeId: e.node?.id, name: e.node?.name });
  } else if (e?.type === 'healing.healed') {
    return mapped(DashboardEvents.SESSION_HEALED, {
      id: e.sessionId,
      deviceUdid: e.udid,
      strategy: e.strategy,
      selector: e.selector,
      healedStrategy: e.healedStrategy,
      healedSelector: e.healedSelector,
      confidence: e.confidence,
    });
  } else if (typeof e?.type === 'string' && e.type.startsWith('booking.')) {
    return mapped(DashboardEvents.BOOKING_CHANGED, {
      id: e.bookingId,
      deviceId: e.deviceId,
      udid: e.udid,
      deviceName: e.deviceName ?? null,
      state: e.type.slice('booking.'.length),
      bookedBy: e.bookedBy,
      reason: e.reason ?? null,
    });
  } else if (e?.type === 'session.ended') {
    return mapped(DashboardEvents.SESSION_STOPPED, {
      id: e.sessionId,
      status: e.status,
      failure_reason: e.failureReason ?? '',
      origin: originOf(e),
    });
  }
  return null;
}
