import { expect } from 'chai';
import { StreamHealth, WINDOW_S, summarise } from '../../src/stream/StreamHealth';

describe('StreamHealth (STR-012)', () => {
  let t: number;
  let health: StreamHealth;
  beforeEach(() => {
    t = 1_000_000_000_000;
    health = new StreamHealth(() => t);
  });

  it('times a start to its first picture, once, and counts it as started', () => {
    health.requested('s1', 'dev-1', 'udid-1');
    t += 1_800;
    health.firstPicture('s1');
    t += 5_000;
    health.firstPicture('s1'); // a rotation sends meta again
    const snap = health.snapshot();
    expect(snap.open[0]).to.include({ deviceId: 'dev-1', udid: 'udid-1', startupMs: 1_800 });
    expect(snap.events).to.deep.equal([
      { kind: 'started', deviceId: 'dev-1', at: 1_000_000_001_800, startupMs: 1_800 },
    ]);
  });

  it('averages frames and bytes over the last whole seconds, not the one still filling', () => {
    health.requested('s1', 'dev-1', 'u');
    // 30 frames of 1 000 bytes in each of WINDOW_S whole seconds.
    for (let sec = 0; sec < WINDOW_S; sec++) {
      for (let f = 0; f < 30; f++) {
        health.frame('s1', 1_000);
        t += 1000 / 30;
      }
    }
    // Into the next second: these frames are not counted yet.
    for (let f = 0; f < 50; f++) health.frame('s1', 1_000);
    const [open] = health.snapshot().open;
    expect(open!.fps).to.be.closeTo(30, 0.5);
    expect(open!.kbps).to.be.closeTo(240, 5); // 30 000 bytes a second
    expect(open!.lastFrameAt).to.equal(t);
  });

  it('shows a quiet stream as 0 fps once its frames are older than the window', () => {
    health.requested('s1', 'dev-1', 'u');
    health.frame('s1', 500);
    t += (WINDOW_S + 2) * 1000;
    expect(health.snapshot().open[0]!.fps).to.equal(0);
  });

  it('records a failed start once, and not for a stream that already started', () => {
    health.requested('s1', 'dev-1', 'u');
    health.startFailed('s1', 'node_refused');
    health.ended('s1', 'start_failed', 1);
    health.requested('s2', 'dev-2', 'u2');
    health.firstPicture('s2');
    health.startFailed('s2', 'open_timeout');
    const kinds = health.snapshot().events.map((e) => e.kind);
    expect(kinds).to.deep.equal(['start_failed', 'started']);
    expect(health.snapshot().open.map((o) => o.deviceId)).to.deep.equal(['dev-2']);
  });

  it('counts a drop only when a started stream stops under watching viewers', () => {
    for (const [id, started, viewers, cause] of [
      ['a', true, 2, 'device_stream_stopped'],
      ['b', true, 0, 'device_stream_stopped'],
      ['c', false, 1, 'device_stream_stopped'],
      ['d', true, 1, 'no_viewers'],
      ['e', true, 3, 'node_lost'],
    ] as const) {
      health.requested(id, `dev-${id}`, id);
      if (started) health.firstPicture(id);
      health.ended(id, cause, viewers);
    }
    const drops = health.snapshot().events.filter((e) => e.kind === 'dropped');
    expect(drops).to.deep.equal([
      { kind: 'dropped', deviceId: 'dev-a', at: t, viewers: 2 },
      { kind: 'dropped', deviceId: 'dev-e', at: t, viewers: 3 },
    ]);
  });

  it('forgets events older than an hour', () => {
    health.requested('s1', 'dev-1', 'u');
    health.slowViewer('s1');
    t += 61 * 60 * 1000;
    health.slowViewer('s1');
    expect(health.snapshot().events).to.have.length(1);
  });

  it('summarises one organisation: its devices only, failing devices first, startup quantiles', () => {
    const at = t;
    const events = [
      { kind: 'started', deviceId: 'a1', at, startupMs: 1_000 },
      { kind: 'started', deviceId: 'a1', at, startupMs: 3_000 },
      { kind: 'started', deviceId: 'a2', at, startupMs: 2_000 },
      { kind: 'start_failed', deviceId: 'a2', at, cause: 'node_refused' },
      { kind: 'start_failed', deviceId: 'a2', at: at + 1, cause: 'open_timeout' },
      { kind: 'start_failed', deviceId: 'a1', at, cause: 'node_refused' },
      { kind: 'dropped', deviceId: 'a1', at, viewers: 1 },
      { kind: 'slow_viewer', deviceId: 'a2', at },
      { kind: 'start_failed', deviceId: 'b1', at, cause: 'node_refused' },
    ] as const;
    const s = summarise([...events], new Set(['a1', 'a2']));
    expect(s).to.deep.include({
      starts: 3,
      failedStarts: 3,
      failedByCause: { node_refused: 2, open_timeout: 1 },
      startupMsMedian: 2_000,
      startupMsP95: 3_000,
      dropped: 1,
      slowViewers: 1,
    });
    expect(s.failingDevices.map((f) => [f.deviceId, f.failures, f.lastCause])).to.deep.equal([
      ['a2', 2, 'open_timeout'],
      ['a1', 1, 'node_refused'],
    ]);
    expect(summarise([], new Set(['a1'])).startupMsMedian).to.equal(null);
  });
});
