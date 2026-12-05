import { expect } from 'chai';
import {
  deletedIn,
  failureWords,
  keptLine,
  keptStateOf,
  manualStatus,
  mayStartManual,
  sessionEndActivity,
  timeLeft,
  unkeptLine,
  withKeepNotice,
} from '../../web/src/manualSessionModel';
import { runSessionOf, type RawRunSession } from '../../web/src/runModel';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

describe('Manual sessions as the dashboard words them (manualSessionModel.ts)', () => {
  it('asks for a manual session only for a person, as the Hub allows it', () => {
    const user = { actor: { type: 'user' } };
    expect(mayStartManual(user, 'cookie')).to.equal(true);
    expect(mayStartManual(user, 'key')).to.equal(true);
    // The bootstrap key, open development mode and a service account's key take control as
    // before: the Hub would refuse `manual` for them.
    expect(mayStartManual({ actor: { type: 'bootstrap' } }, 'key')).to.equal(false);
    expect(mayStartManual({ actor: { type: 'bootstrap' } }, 'open')).to.equal(false);
    expect(mayStartManual({ actor: { type: 'service_account' } }, 'key')).to.equal(false);
    expect(mayStartManual(user, 'open')).to.equal(false);
    expect(mayStartManual(null, 'cookie')).to.equal(false);
  });

  it('says when an unkept session is deleted, with the Hub’s own grace', () => {
    expect(unkeptLine(24)).to.equal('Not kept. Deleted 24 hours after you finish.');
    expect(unkeptLine(1)).to.equal('Not kept. Deleted 1 hour after you finish.');
    expect(unkeptLine(0)).to.equal('Not kept. Deleted when you finish.');
    // Unknown grace: no number rather than a wrong one.
    expect(unkeptLine(null)).to.equal('Not kept. Deleted after you finish.');
  });

  it('says why a session was kept, in words', () => {
    expect(keptLine('keep')).to.equal('Kept by you');
    expect(keptLine('recording')).to.equal('Kept: recording started');
    expect(keptLine('screenshot')).to.equal('Kept: screenshot taken');
    expect(keptLine('mark')).to.equal('Kept: mark added');
    expect(keptLine('bookmark')).to.equal('Kept: bookmark added');
    expect(keptLine('backfill')).to.equal('Kept');
    expect(keptLine(null)).to.equal('Kept');
  });

  it('tells a storing control’s tooltip that it keeps the session only while unkept', () => {
    expect(withKeepNotice('Save a still of the screen', true)).to.equal(
      'Save a still of the screen. Keeps this session.',
    );
    expect(withKeepNotice('Save a still of the screen', false)).to.equal(
      'Save a still of the screen',
    );
  });

  it('counts the time left down to the minute, never ticking seconds', () => {
    expect(timeLeft(23 * 3_600_000 + 59 * 60_000 + 30_000)).to.equal('23h 59m');
    expect(timeLeft(12 * 60_000 + 5_000)).to.equal('12m');
    expect(timeLeft(59_000)).to.equal('less than a minute');
  });

  it('says when a recent manual session goes: the time left, or the grace while it runs', () => {
    expect(deletedIn('2026-12-05T14:05:00.000Z', NOW, 24)).to.equal('Deleted in 2h 5m');
    expect(deletedIn('2026-12-05T11:59:00.000Z', NOW, 24)).to.equal('Deleted soon');
    expect(deletedIn(null, NOW, 24)).to.equal('Deleted 24 hours after you finish');
    expect(deletedIn(null, NOW, 0)).to.equal('Deleted when you finish');
    expect(deletedIn(null, NOW, null)).to.equal('Deleted after you finish');
  });

  it('never reads a manual session as passed or failed', () => {
    expect(manualStatus({ origin: 'manual', status: 'failed' })).to.equal('Ended');
    expect(manualStatus({ origin: 'manual', status: 'success' })).to.equal('Ended');
    expect(manualStatus({ origin: 'manual', status: 'running' })).to.equal('Running');
    // A test run keeps its verdict.
    expect(manualStatus({ origin: 'test', status: 'failed' })).to.equal(null);
    expect(manualStatus({ status: 'failed' })).to.equal(null);
  });

  it('works out a held session’s kept state from the recent list, never from the keep route', () => {
    const recent = [{ id: 'ses_a' }, { id: 'ses_b' }];
    expect(keptStateOf('ses_a', recent)).to.deep.equal({ kept: false });
    expect(keptStateOf('ses_z', recent)).to.deep.equal({ kept: true, reason: null });
  });

  it('says a manual session ended on the live activity line; a test run keeps its verdict', () => {
    expect(
      sessionEndActivity({
        id: 's1',
        status: 'failed',
        origin: 'manual',
        failure_reason: 'lease expired',
      }),
    ).to.deep.equal({ kind: 'end', msg: 'Session s1 ended', sub: 'lease expired' });
    expect(
      sessionEndActivity({ id: 's2', status: 'failed', origin: 'test', failure_reason: 'boom' }),
    ).to.deep.equal({ kind: 'fail', msg: 'Session s2 failed', sub: 'boom' });
    expect(sessionEndActivity({ id: 's3', status: 'success' })).to.deep.equal({
      kind: 'pass',
      msg: 'Session s3 success',
      sub: '',
    });
  });

  it('shows the Hub’s sentence for a refusal rather than its code', () => {
    const refused = Object.assign(new Error('manual_not_kept'), {
      code: 'manual_not_kept',
      detail: 'The tester has not kept this manual session',
    });
    expect(failureWords(refused, 'Not done')).to.equal(
      'The tester has not kept this manual session',
    );
    expect(failureWords(new Error('lease_not_held'), 'Not done')).to.equal('lease_not_held');
    expect(failureWords(null, 'Not done')).to.equal('Not done');
  });
});

describe('Session rows carry their origin (runModel.ts)', () => {
  const raw = (over: Partial<RawRunSession> = {}): RawRunSession => ({
    id: 'ses_1',
    name: 'Manual control',
    status: 'failed',
    build: null,
    startedAt: '2026-12-05T11:00:00.000Z',
    endedAt: '2026-12-05T11:10:00.000Z',
    failureReason: 'lease expired',
    device: { udid: 'R58M', name: 'Galaxy S21', platform: 'ANDROID', version: '14' },
    recording: false,
    ...over,
  });

  it('keeps manual, and reads a row from an older Hub as a test run', () => {
    expect(runSessionOf(raw({ origin: 'manual' })).origin).to.equal('manual');
    expect(runSessionOf(raw({ origin: 'test' })).origin).to.equal('test');
    expect(runSessionOf(raw()).origin).to.equal('test');
  });
});
