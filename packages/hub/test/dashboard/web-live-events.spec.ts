import { expect } from 'chai';
import {
  dashboardEventOf,
  DashboardEvents,
  followLiveEvents,
  type LiveEventsDeps,
  type LiveState,
  type StreamResponse,
} from '../../web/src/liveEvents';

/** A response whose body the test writes lines into and ends. */
function stream(status = 200) {
  const chunks: (Uint8Array | null)[] = [];
  let wake: (() => void) | null = null;
  let cancelled = false;
  const encoder = new TextEncoder();
  const push = (c: Uint8Array | null) => {
    chunks.push(c);
    wake?.();
  };
  const response: StreamResponse = {
    status,
    ok: status >= 200 && status < 300,
    body: {
      getReader: () => ({
        read: async () => {
          for (;;) {
            if (cancelled) return { done: true };
            if (chunks.length > 0) {
              const c = chunks.shift()!;
              return c === null ? { done: true } : { value: c, done: false };
            }
            await new Promise<void>((r) => (wake = r));
            wake = null;
          }
        },
        cancel: async () => {
          cancelled = true;
          wake?.();
        },
      }),
    },
  };
  return {
    response,
    line: (o: object) => push(encoder.encode(JSON.stringify(o) + '\n')),
    bytes: (b: Uint8Array) => push(b),
    end: () => push(null),
    get cancelled() {
      return cancelled;
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

function harness(responses: (StreamResponse | Error)[]) {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const statuses: boolean[] = [];
  const states: LiveState[] = [];
  const events: any[] = [];
  let opens = 0;
  let unauthorized = 0;
  let endedByHub = 0;
  let accessChanged = 0;
  let clock = 0;
  const deps: LiveEventsDeps = {
    open: async () => {
      const r = responses[opens++];
      if (!r) return new Promise<StreamResponse>(() => undefined);
      if (r instanceof Error) throw r;
      return r;
    },
    onEvent: (e) => events.push(e),
    onStatus: (state) => {
      states.push(state);
      statuses.push(state === 'connected');
    },
    onUnauthorized: () => unauthorized++,
    onEndedByHub: () => endedByHub++,
    onAccessChanged: () => accessChanged++,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
    now: () => clock,
  };
  return {
    deps,
    statuses,
    states,
    events,
    get opens() {
      return opens;
    },
    get unauthorized() {
      return unauthorized;
    },
    get endedByHub() {
      return endedByHub;
    },
    get accessChanged() {
      return accessChanged;
    },
    advance: (ms: number) => (clock += ms),
    /** The reconnect timers still pending (not the idle watchdog). */
    retries: () => timers.filter((t) => !t.cleared && t.ms !== 40_000),
    watchdogs: () => timers.filter((t) => !t.cleared && t.ms === 40_000),
    fire: async (t: { fn: () => void; cleared: boolean }) => {
      t.cleared = true;
      t.fn();
      await flush();
    },
  };
}

describe('Live events connection state (liveEvents.ts)', () => {
  it('is connected once the Hub answers the stream', async () => {
    const s = stream();
    const h = harness([s.response]);
    const live = followLiveEvents(h.deps);
    await flush();
    expect(h.statuses).to.deep.equal([true]);
    expect(live.connected()).to.equal(true);
  });

  it('goes offline when the stream drops and is connected again after the reconnect', async () => {
    const first = stream();
    const second = stream();
    const h = harness([first.response, second.response]);
    const live = followLiveEvents(h.deps);
    await flush();
    first.end();
    await flush();
    expect(h.statuses).to.deep.equal([true, false]);
    expect(live.connected()).to.equal(false);

    const [retry] = h.retries();
    expect(retry.ms).to.equal(1_000);
    await h.fire(retry);
    expect(h.opens).to.equal(2);
    expect(h.statuses).to.deep.equal([true, false, true]);
    expect(live.connected()).to.equal(true);
  });

  it('is not connected by a failed answer, and tries again later', async () => {
    const s = stream();
    const h = harness([stream(502).response, new Error('network'), s.response]);
    const live = followLiveEvents(h.deps);
    await flush();
    expect(h.statuses).to.deep.equal([]);
    expect(live.connected()).to.equal(false);
    expect(h.retries()[0].ms).to.equal(1_000);
    await h.fire(h.retries()[0]);
    // Backs off while it keeps failing.
    expect(h.retries()[0].ms).to.equal(2_000);
    await h.fire(h.retries()[0]);
    expect(h.statuses).to.deep.equal([true]);
  });

  it('returns to sign-in on a 401 and stops trying', async () => {
    const h = harness([stream(401).response]);
    followLiveEvents(h.deps);
    await flush();
    expect(h.unauthorized).to.equal(1);
    expect(h.retries()).to.have.length(0);
  });

  it('passes on events but not the hello and ping lines', async () => {
    const s = stream();
    const h = harness([s.response]);
    followLiveEvents(h.deps);
    await flush();
    s.line({ type: 'hello' });
    s.line({ type: 'ping' });
    s.line({ type: 'session.started', sessionId: 'ses_1' });
    await flush();
    expect(h.events).to.deep.equal([{ type: 'session.started', sessionId: 'ses_1' }]);
  });

  it('drops a stream that has been silent past two pings and reconnects', async () => {
    const first = stream();
    const second = stream();
    const h = harness([first.response, second.response]);
    followLiveEvents(h.deps);
    await flush();
    const [watchdog] = h.watchdogs();
    expect(watchdog).to.not.equal(undefined);
    await h.fire(watchdog);
    expect(first.cancelled).to.equal(true);
    expect(h.statuses).to.deep.equal([true, false]);
    await h.fire(h.retries()[0]);
    expect(h.statuses).to.deep.equal([true, false, true]);
  });

  it('tells the page when the Hub ends a stream that was up a while for its credential', async () => {
    const s = stream();
    const h = harness([s.response]);
    followLiveEvents(h.deps);
    await flush();
    h.advance(6_000);
    s.line({ type: 'ended', reason: 'no longer allowed to watch' });
    s.end();
    await flush();
    expect(h.endedByHub).to.equal(1);
  });

  it('reconnects without reloading when the Hub says the access changed', async () => {
    const first = stream();
    const second = stream();
    const h = harness([first.response, second.response]);
    const live = followLiveEvents(h.deps);
    await flush();
    h.advance(6_000);
    first.line({ type: 'ended', reason: 'access changed' });
    first.end();
    await flush();
    expect(h.endedByHub).to.equal(0);
    expect(h.accessChanged).to.equal(1);
    const [retry] = h.retries();
    expect(retry.ms).to.be.at.most(1_000);
    await h.fire(retry);
    expect(h.opens).to.equal(2);
    expect(live.connected()).to.equal(true);
  });

  it('stop() closes the stream and does not reconnect', async () => {
    const s = stream();
    const h = harness([s.response]);
    const live = followLiveEvents(h.deps);
    await flush();
    live.stop();
    await flush();
    expect(s.cancelled).to.equal(true);
    expect(h.retries()).to.have.length(0);
  });

  it('backs off when the Hub accepts the stream and ends it at once, again and again', async () => {
    const ended = () => {
      const s = stream();
      s.end();
      return s.response;
    };
    const h = harness([ended(), ended(), ended(), ended()]);
    followLiveEvents(h.deps);
    await flush();
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [retry] = h.retries();
      delays.push(retry.ms);
      await h.fire(retry);
    }
    expect(delays).to.deep.equal([1_000, 2_000, 4_000]);
  });

  it('starts the back-off over once a stream has carried a ping', async () => {
    const ended = () => {
      const s = stream();
      s.end();
      return s.response;
    };
    const live = stream();
    const h = harness([ended(), ended(), live.response]);
    followLiveEvents(h.deps);
    await flush();
    await h.fire(h.retries()[0]);
    await h.fire(h.retries()[0]);
    live.line({ type: 'ping' });
    live.end();
    await flush();
    expect(h.retries()[0].ms).to.equal(1_000);
  });

  for (const status of [403, 404]) {
    it(`turns live updates off on a ${status} and stops trying`, async () => {
      const h = harness([stream(status).response]);
      const live = followLiveEvents(h.deps);
      await flush();
      expect(h.states).to.deep.equal(['forbidden']);
      expect(live.state()).to.equal('forbidden');
      expect(live.connected()).to.equal(false);
      expect(h.retries()).to.have.length(0);
      expect(h.unauthorized).to.equal(0);
    });
  }

  it('keeps retrying on a 503', async () => {
    const h = harness([stream(503).response]);
    const live = followLiveEvents(h.deps);
    await flush();
    expect(live.state()).to.equal('offline');
    expect(h.retries()).to.have.length(1);
  });

  it('joins a line split across two reads, inside a multi-byte character', async () => {
    const s = stream();
    const h = harness([s.response]);
    followLiveEvents(h.deps);
    await flush();
    const bytes = new TextEncoder().encode(
      JSON.stringify({ type: 'node.online', node: { name: 'café' } }) + '\n',
    );
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    s.bytes(bytes.slice(0, cut));
    await flush();
    expect(h.events).to.deep.equal([]);
    s.bytes(bytes.slice(cut));
    await flush();
    expect(h.events).to.deep.equal([{ type: 'node.online', node: { name: 'café' } }]);
  });
});

describe('dashboard event mapping', () => {
  it('maps healing.healed onto session_healed with its locators and score only', () => {
    expect(
      dashboardEventOf({
        type: 'healing.healed',
        at: '2026-11-29T12:00:00.000Z',
        sessionId: 's-1',
        udid: 'pixel',
        platform: 'android',
        command: 'findElement',
        strategy: 'id',
        selector: 'login',
        healedStrategy: 'xpath',
        healedSelector: '//Button',
        confidence: 0.9,
      }),
    ).to.deep.equal({
      event: DashboardEvents.SESSION_HEALED,
      payload: {
        id: 's-1',
        deviceUdid: 'pixel',
        strategy: 'id',
        selector: 'login',
        healedStrategy: 'xpath',
        healedSelector: '//Button',
        confidence: 0.9,
      },
    });
  });

  it("carries a session's origin on its start and end, so a manual one only ends", () => {
    const base = {
      at: '2026-12-05T12:00:00.000Z',
      sessionId: 's-m',
      name: 'Manual control',
      build: null,
      udid: 'pixel',
      deviceName: 'Pixel',
      platform: 'android',
      failureReason: 'lease expired',
    };
    expect(
      dashboardEventOf({ type: 'session.ended', status: 'failed', origin: 'manual', ...base }),
    ).to.deep.equal({
      event: DashboardEvents.SESSION_STOPPED,
      payload: { id: 's-m', status: 'failed', failure_reason: 'lease expired', origin: 'manual' },
    });
    expect(
      (
        dashboardEventOf({
          type: 'session.started',
          status: 'running',
          origin: 'manual',
          ...base,
        }) as any
      ).payload.origin,
    ).to.equal('manual');
    // An older Hub sends none: a test run.
    expect(
      (dashboardEventOf({ type: 'session.ended', status: 'failed', ...base }) as any).payload
        .origin,
    ).to.equal('test');
  });

  it('ignores an event type the views do not read', () => {
    expect(dashboardEventOf({ type: 'something.new' })).to.equal(null);
  });
});
