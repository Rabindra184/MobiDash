import { expect } from 'chai';
import { effectLabel, lastNoEffectBeforeFailure } from '../../web/src/effectModel';
import type { TimelineEntry } from '../../web/src/types';

type Effect = NonNullable<TimelineEntry['effect']>;
const fx = (over: Partial<Effect> = {}): Effect => ({
  result: 'changed',
  reason: null,
  typed: null,
  ms: 300,
  ...over,
});

const entry = (seq: number, over: Partial<TimelineEntry> = {}): TimelineEntry => ({
  id: `c${seq}`,
  seq,
  kind: 'command',
  at: '2026-12-06T10:00:00.000Z',
  durationMs: 10,
  method: 'POST',
  path: '/element/x/click',
  name: 'click',
  detail: null,
  status: 200,
  error: null,
  message: null,
  screenshotArtifactId: null,
  correlation: {
    appiumSessionId: null,
    tunnelId: null,
    tunnelRequestId: null,
    clientRequestId: null,
  },
  effect: null,
  ...over,
});

describe('dashboard action effect model', () => {
  it('says nothing for a changed screen and for a command with no effect data', () => {
    expect(effectLabel(fx())).to.equal(null);
    expect(effectLabel(null)).to.equal(null);
    expect(effectLabel(undefined)).to.equal(null);
  });

  it('words no effect without claiming a settle time', () => {
    expect(effectLabel(fx({ result: 'no_effect' }))).to.equal('No change within the settle time');
  });

  it('words a typed-text mismatch, even when the screen changed', () => {
    expect(effectLabel(fx({ typed: 'mismatch' }))).to.equal('Typed text did not match');
    expect(effectLabel(fx({ result: 'no_effect', typed: 'mismatch' }))).to.equal(
      'Typed text did not match',
    );
  });

  it('gives each unknown reason its own plain words', () => {
    const word = (reason: Effect['reason']) => effectLabel(fx({ result: 'unknown', reason }));
    expect(word('blind')).to.equal('The screen could not be read where this was done');
    expect(word('webview')).to.equal('Not checked in a web view');
    expect(word('read_failed')).to.equal('The screen could not be read');
    expect(word('timeout')).to.equal('The device was slow to answer');
    expect(word('budget')).to.equal('The check ran out of time');
    expect(word('late')).to.equal('The screen changed after the wait');
    expect(word('unsupported')).to.equal('Not checked on this driver');
    expect(word(null)).to.equal('Not checked');
  });

  describe('lastNoEffectBeforeFailure', () => {
    const noEffect = fx({ result: 'no_effect' });

    it('returns the nearest earlier no-effect command and how many steps before the failure', () => {
      const entries = [
        entry(10, { effect: noEffect }),
        entry(14, { effect: noEffect }),
        entry(15),
        entry(20, { status: 404, name: 'find' }),
        entry(21, { effect: noEffect }),
      ];
      const found = lastNoEffectBeforeFailure(entries);
      expect(found?.entry.seq).to.equal(14);
      expect(found?.stepsBefore).to.equal(6);
    });

    it('is null when no command failed', () => {
      expect(lastNoEffectBeforeFailure([entry(1, { effect: noEffect }), entry(2)])).to.equal(null);
    });

    it('is null when nothing before the failure had no effect', () => {
      const entries = [entry(1, { effect: fx() }), entry(2, { status: 500 })];
      expect(lastNoEffectBeforeFailure(entries)).to.equal(null);
    });

    it('anchors on the first of two failed commands, ignoring a no-effect between them', () => {
      const entries = [
        entry(3, { effect: noEffect }),
        entry(5, { status: 404 }),
        entry(7, { effect: noEffect }),
        entry(9, { status: 500 }),
      ];
      const found = lastNoEffectBeforeFailure(entries);
      expect(found?.entry.seq).to.equal(3);
      expect(found?.stepsBefore).to.equal(2);
    });

    it('works in order even when entries arrive unsorted', () => {
      const entries = [entry(5, { status: 404 }), entry(2, { effect: noEffect }), entry(1)];
      expect(lastNoEffectBeforeFailure(entries)?.stepsBefore).to.equal(3);
    });
  });
});
