/**
 * Stream health (STR-012): what the relay sees of each device stream, kept in this Hub's memory.
 *
 * - For each open stream: when it was asked for, how long its first picture took, frames and
 *   bytes over the last few seconds, the age of its last frame, and its viewers.
 * - For the last hour: each start (and how long it took), each start that failed and why, each
 *   stream that stopped while people were watching ("dropped"), and each viewer cut off for
 *   falling behind.
 *
 * A screen that does not change may send no frames, so frame rate and last-frame age are shown
 * as information, never as a fault. The faults are the events above. Causes are a fixed set
 * named by the relay, never the Node's own message.
 *
 * Per Hub and reset at restart, like the relay itself (docs/adr/0033).
 */

/** Why a start failed. */
export type StartFailure = 'node_refused' | 'open_timeout';
/** Why an open stream ended. */
export type EndCause =
  | 'device_stream_stopped'
  | 'node_lost'
  | 'no_viewers'
  | 'hub_shutdown'
  | 'start_failed'
  | 'other';

export type StreamEvent =
  | { kind: 'started'; deviceId: string; at: number; startupMs: number }
  | { kind: 'start_failed'; deviceId: string; at: number; cause: StartFailure }
  | { kind: 'dropped'; deviceId: string; at: number; viewers: number }
  | { kind: 'slow_viewer'; deviceId: string; at: number };

export interface OpenStreamHealth {
  deviceId: string;
  udid: string;
  /** When the relay asked the Node for it. */
  requestedAt: number;
  /** First picture's delay; null until it arrives. */
  startupMs: number | null;
  viewers: number;
  /** Frames a second and kilobits a second over the last `WINDOW_S` whole seconds. */
  fps: number;
  kbps: number;
  /** Null before the first frame. */
  lastFrameAt: number | null;
}

export interface StreamHealthSnapshot {
  at: number;
  /** When this Hub began counting (its relay started): tells one Hub's figures from another's. */
  since: number;
  open: OpenStreamHealth[];
  /** The last hour's events, oldest first. */
  events: StreamEvent[];
}

/** Seconds the rates are averaged over. */
export const WINDOW_S = 5;
const HOUR_MS = 60 * 60 * 1000;
/** A bound on the event list whatever happens; an hour of a busy lab is far below it. */
const MAX_EVENTS = 20_000;

interface Tracked {
  deviceId: string;
  udid: string;
  requestedAt: number;
  startupMs: number | null;
  viewers: number;
  lastFrameAt: number | null;
  // One bucket per second, a ring of WINDOW_S + 1 (the current second is still filling).
  second: number;
  frames: Int32Array;
  bytes: Float64Array;
}

export class StreamHealth {
  private readonly open = new Map<string, Tracked>();
  private events: StreamEvent[] = [];
  private readonly since: number;

  constructor(private readonly now: () => number = Date.now) {
    this.since = now();
  }

  /** The relay asked a Node for `streamId`. */
  requested(streamId: string, deviceId: string, udid: string): void {
    const t = this.now();
    this.open.set(streamId, {
      deviceId,
      udid,
      requestedAt: t,
      startupMs: null,
      viewers: 0,
      lastFrameAt: null,
      second: Math.floor(t / 1000),
      frames: new Int32Array(WINDOW_S + 1),
      bytes: new Float64Array(WINDOW_S + 1),
    });
  }

  /** The stream's first picture metadata; later ones (a rotation) change nothing. */
  firstPicture(streamId: string): void {
    const s = this.open.get(streamId);
    if (!s || s.startupMs !== null) return;
    const t = this.now();
    s.startupMs = t - s.requestedAt;
    this.push({ kind: 'started', deviceId: s.deviceId, at: t, startupMs: s.startupMs });
  }

  /** One video frame of `bytes`. Called for every frame: no allocation here. */
  frame(streamId: string, bytes: number): void {
    const s = this.open.get(streamId);
    if (!s) return;
    const t = this.now();
    this.roll(s, Math.floor(t / 1000));
    const i = s.second % s.frames.length;
    s.frames[i] += 1;
    s.bytes[i] += bytes;
    s.lastFrameAt = t;
  }

  viewers(streamId: string, count: number): void {
    const s = this.open.get(streamId);
    if (s) s.viewers = count;
  }

  /** A viewer was disconnected for falling too far behind. */
  slowViewer(streamId: string): void {
    const s = this.open.get(streamId);
    if (s) this.push({ kind: 'slow_viewer', deviceId: s.deviceId, at: this.now() });
  }

  /** The stream never got its first picture. */
  startFailed(streamId: string, cause: StartFailure): void {
    const s = this.open.get(streamId);
    if (!s || s.startupMs !== null) return;
    this.push({ kind: 'start_failed', deviceId: s.deviceId, at: this.now(), cause });
  }

  /** The stream is gone. Stopping under watching viewers after it started counts as a drop. */
  ended(streamId: string, cause: EndCause, viewers: number): void {
    const s = this.open.get(streamId);
    if (!s) return;
    this.open.delete(streamId);
    const stopped = cause === 'device_stream_stopped' || cause === 'node_lost';
    if (stopped && s.startupMs !== null && viewers > 0) {
      this.push({ kind: 'dropped', deviceId: s.deviceId, at: this.now(), viewers });
    }
  }

  snapshot(): StreamHealthSnapshot {
    const t = this.now();
    this.prune(t);
    const nowSecond = Math.floor(t / 1000);
    const open = [...this.open.values()].map((s): OpenStreamHealth => {
      this.roll(s, nowSecond);
      // Whole seconds only: the current one is still filling.
      let frames = 0;
      let bytes = 0;
      for (let k = 1; k <= WINDOW_S; k++) {
        const i = (nowSecond - k) % s.frames.length;
        frames += s.frames[i]!;
        bytes += s.bytes[i]!;
      }
      return {
        deviceId: s.deviceId,
        udid: s.udid,
        requestedAt: s.requestedAt,
        startupMs: s.startupMs,
        viewers: s.viewers,
        fps: Math.round((frames / WINDOW_S) * 10) / 10,
        kbps: Math.round((bytes * 8) / 1000 / WINDOW_S),
        lastFrameAt: s.lastFrameAt,
      };
    });
    return { at: t, since: this.since, open, events: [...this.events] };
  }

  /** Clears the buckets of the seconds that passed since the stream last moved on. */
  private roll(s: Tracked, second: number): void {
    if (second <= s.second) return;
    const gap = Math.min(second - s.second, s.frames.length);
    for (let k = 1; k <= gap; k++) {
      const i = (s.second + k) % s.frames.length;
      s.frames[i] = 0;
      s.bytes[i] = 0;
    }
    s.second = second;
  }

  private push(e: StreamEvent): void {
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  private prune(t: number): void {
    const from = this.events.findIndex((e) => t - e.at <= HOUR_MS);
    if (from === -1) this.events = [];
    else if (from > 0) this.events = this.events.slice(from);
  }
}

/** The last hour of one organisation's devices, summed for the Lab page and the metrics. */
export function summarise(events: StreamEvent[], deviceIds: ReadonlySet<string>) {
  const mine = events.filter((e) => deviceIds.has(e.deviceId));
  const startups = mine
    .filter((e): e is Extract<StreamEvent, { kind: 'started' }> => e.kind === 'started')
    .map((e) => e.startupMs)
    .sort((a, b) => a - b);
  const failures = mine.filter(
    (e): e is Extract<StreamEvent, { kind: 'start_failed' }> => e.kind === 'start_failed',
  );
  const byDevice = new Map<string, { failures: number; last: StartFailure; at: number }>();
  for (const f of failures) {
    const prev = byDevice.get(f.deviceId);
    byDevice.set(f.deviceId, { failures: (prev?.failures ?? 0) + 1, last: f.cause, at: f.at });
  }
  const pick = (q: number) =>
    startups.length
      ? startups[Math.min(startups.length - 1, Math.floor(q * startups.length))]!
      : null;
  return {
    starts: startups.length,
    failedStarts: failures.length,
    failedByCause: {
      node_refused: failures.filter((f) => f.cause === 'node_refused').length,
      open_timeout: failures.filter((f) => f.cause === 'open_timeout').length,
    },
    startupMsMedian: pick(0.5),
    startupMsP95: pick(0.95),
    dropped: mine.filter((e) => e.kind === 'dropped').length,
    slowViewers: mine.filter((e) => e.kind === 'slow_viewer').length,
    /** Devices whose streams failed to start, most failures first. */
    failingDevices: [...byDevice.entries()]
      .map(([deviceId, v]) => ({ deviceId, failures: v.failures, lastCause: v.last, lastAt: v.at }))
      .sort((a, b) => b.failures - a.failures || b.lastAt - a.lastAt),
  };
}
