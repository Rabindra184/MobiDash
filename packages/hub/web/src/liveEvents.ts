// Following `GET /v1/events` (docs/adr/0040), the NDJSON stream of the organisation's device,
// session and Node events. No React, no browser globals beyond TextDecoder and no `./api`, so the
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

export interface LiveEventsDeps {
  /** Opens the stream (`GET /v1/events` with the current credential). */
  open: () => Promise<StreamResponse>;
  /** Each event line, without the stream's own `hello`, `ping` and `ended` lines. */
  onEvent: (event: any) => void;
  /** Connected while a stream the Hub accepted is open. */
  onStatus: (connected: boolean) => void;
  /** The Hub no longer accepts the credential (401): nothing is retried. */
  onUnauthorized: () => void;
  /**
   * The Hub ended a stream that had been up a while because the credential stopped allowing it
   * (signed out, key revoked, organisation changed in another tab).
   */
  onEndedByHub: () => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
}

/** The Hub pings every 15 s: this long without a byte and the connection is gone. */
export const IDLE_MS = 40_000;
/** A stream refused at once is not a reason to reload; one that ran this long is. */
const SETTLED_MS = 5_000;
const ENDED_FOR_CREDENTIAL = 'no longer allowed to watch';

export interface LiveEventsHandle {
  connected(): boolean;
  stop(): void;
}

export function followLiveEvents(deps: LiveEventsDeps): LiveEventsHandle {
  let connected = false;
  let stopped = false;
  let failures = 0;
  let reader: StreamReader | null = null;
  let retry: unknown = null;
  let watchdog: unknown = null;

  const setStatus = (c: boolean) => {
    if (c === connected) return;
    connected = c;
    deps.onStatus(c);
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
    setStatus(false);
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
      setStatus(false);
      deps.onUnauthorized();
      return;
    }
    if (!res.ok || !res.body) {
      later();
      return;
    }
    const r = res.body.getReader();
    reader = r;
    const openedAt = deps.now();
    failures = 0;
    setStatus(true);
    armWatchdog(r);
    const decoder = new TextDecoder();
    let buffered = '';
    let endedForCredential = false;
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
          if (event?.type === 'hello' || event?.type === 'ping') continue;
          if (event?.type === 'ended') {
            endedForCredential = event.reason === ENDED_FOR_CREDENTIAL;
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
    if (endedForCredential && deps.now() - openedAt > SETTLED_MS) {
      setStatus(false);
      deps.onEndedByHub();
      return;
    }
    later();
  };

  void run();

  return {
    connected: () => connected,
    stop: () => {
      stopped = true;
      if (retry !== null) deps.clearTimer(retry);
      retry = null;
      clearWatchdog();
      void reader?.cancel().catch(() => undefined);
      setStatus(false);
    },
  };
}
