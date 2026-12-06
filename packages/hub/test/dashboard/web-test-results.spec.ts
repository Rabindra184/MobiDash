import { expect } from 'chai';
import {
  failedSessionNote,
  resultCard,
  TEST_STATUS_FILTERS,
  attemptsWord,
  boundedMessage,
  earlierAttempts,
  linkPlatform,
  mergeTestPages,
  newestAttempt,
  noSessionWord,
  openWord,
  runLinkText,
  safeRunUrl,
  shortCommit,
  sourceParts,
  testCountParts,
  testQuery,
  testTotalWord,
  verdictOf,
} from '../../web/src/testResultsModel';
import type { TestAttempt, TestRow, TestSessionLink, TestVariant } from '../../web/src/types';

const link = (over: Partial<TestSessionLink> = {}): TestSessionLink => ({
  sessionId: 'ses_1',
  role: null,
  device: { name: 'Galaxy S21', platform: 'ANDROID' },
  from: null,
  to: null,
  status: 'passed',
  ...over,
});

const attempt = (over: Partial<TestAttempt> = {}): TestAttempt => ({
  id: 'att_1',
  attempt: 1,
  status: 'passed',
  source: 'session',
  startedAt: '2026-12-07T10:00:00.000Z',
  durationMs: 1200,
  message: null,
  sessions: [],
  ...over,
});

const variant = (attempts: TestAttempt[], over: Partial<TestVariant> = {}): TestVariant => ({
  variant: '',
  status: 'passed',
  flaky: false,
  attempts,
  ...over,
});

const row = (testCase: string): TestRow => ({
  testCase,
  suite: null,
  variants: [variant([attempt()])],
});

describe('Test results view model (testResultsModel.ts)', () => {
  it('words every Hub verdict, with an unknown one in its own words', () => {
    expect(verdictOf('passed')).to.deep.equal({ word: 'Passed', tone: 'ok' });
    expect(verdictOf('failed')).to.deep.equal({ word: 'Failed', tone: 'error' });
    expect(verdictOf('skipped')).to.deep.equal({ word: 'Skipped', tone: 'off' });
    expect(verdictOf('not_run')).to.deep.equal({ word: 'Not run', tone: 'warn' });
    expect(verdictOf('running')).to.deep.equal({ word: 'Running', tone: 'busy' });
    expect(verdictOf('unknown')).to.deep.equal({ word: 'No verdict', tone: 'off' });
    expect(verdictOf('new_word')).to.deep.equal({ word: 'New word', tone: 'off' });
  });
  it('filters by the Hub verdicts only, failed first, no flaky', () => {
    expect(TEST_STATUS_FILTERS.map(([k]) => k)).to.deep.equal([
      '',
      'failed',
      'unknown',
      'not_run',
      'running',
      'skipped',
      'passed',
    ]);
  });
  it('names the non-zero counts in header order, flaky apart from the verdicts', () => {
    const parts = testCountParts({
      total: 12,
      passed: 7,
      failed: 2,
      skipped: 1,
      notRun: 0,
      running: 0,
      unknown: 2,
      flaky: 1,
    });
    expect(parts.map((p) => `${p.count} ${p.word}`)).to.deep.equal([
      '2 failed',
      '1 flaky',
      '7 passed',
      '1 skipped',
      '2 no verdict',
    ]);
    expect(parts.find((p) => p.key === 'flaky')!.tone).to.equal('warn');
    expect(testTotalWord(1)).to.equal('1 test result');
    expect(testTotalWord(12)).to.equal('12 test results');
  });
  it('links only a well-formed https run URL without credentials', () => {
    expect(safeRunUrl('https://ci.example.com/runs/1')).to.equal('https://ci.example.com/runs/1');
    for (const bad of [
      'http://ci.example.com/r',
      'javascript:alert(1)',
      'https://u:p@ci.example.com/r',
      'not a url',
      undefined,
      42,
      `https://ci.example.com/${'a'.repeat(2001)}`,
    ]) {
      expect(safeRunUrl(bad), String(bad)).to.equal(null);
    }
    expect(runLinkText()).to.equal('CI run');
    expect(runLinkText('GitHub Actions')).to.equal('GitHub Actions run');
  });
  it('shows branch, short commit, pull request and repository only when given', () => {
    expect(shortCommit('a1b2c3d4e5f6')).to.equal('a1b2c3d');
    expect(
      sourceParts({
        branch: 'main',
        commit: 'a1b2c3d4e5f6',
        pullRequest: 184,
        repository: 'acme/app',
        provider: 'github',
        runUrl: 'https://ci.example.com/r',
      }),
    ).to.deep.equal([
      { key: 'branch', text: 'main', mono: true },
      { key: 'commit', text: 'a1b2c3d', title: 'a1b2c3d4e5f6', mono: true },
      { key: 'pullRequest', text: '#184', mono: false },
      { key: 'repository', text: 'acme/app', mono: true },
    ]);
    expect(sourceParts(null)).to.deep.equal([]);
    expect(sourceParts({ provider: 'github' })).to.deep.equal([]);
  });
  it('keeps the first copy of a test that comes back on a later page', () => {
    const b = row('B');
    const merged = mergeTestPages([row('A'), b], [row('B'), row('C')]);
    expect(merged.map((r) => r.testCase)).to.deep.equal(['A', 'B', 'C']);
    expect(merged[1]).to.equal(b);
  });
  it('reads the newest attempt as the last one, and counts attempts only past one', () => {
    expect(
      newestAttempt(variant([attempt({ attempt: 1 }), attempt({ attempt: 2, durationMs: null })]))!
        .attempt,
    ).to.equal(2);
    expect(newestAttempt(variant([]))).to.equal(null);
    expect(attemptsWord(1)).to.equal(null);
    expect(attemptsWord(3)).to.equal('3 attempts');
  });
  it('lists earlier attempts newest first, leaving out the newest', () => {
    const v = variant([attempt({ attempt: 1 }), attempt({ attempt: 2 }), attempt({ attempt: 3 })]);
    expect(earlierAttempts(v).map((a) => a.attempt)).to.deep.equal([2, 1]);
    expect(v.attempts.map((a) => a.attempt)).to.deep.equal([1, 2, 3]);
    expect(earlierAttempts(variant([attempt()]))).to.deep.equal([]);
    expect(earlierAttempts(variant([]))).to.deep.equal([]);
  });
  it("narrows a linked session's platform to the badge's, whatever its case", () => {
    expect(linkPlatform('ANDROID')).to.equal('android');
    expect(linkPlatform('iOS')).to.equal('ios');
    expect(linkPlatform('windows')).to.equal(null);
    expect(linkPlatform(null)).to.equal(null);
  });
  it('opens at the test start only when the link has a window', () => {
    expect(openWord(link({ from: '2026-12-07T10:00:01.000Z' }))).to.equal('Open at test start');
    expect(openWord(link({ from: null }))).to.equal('Open session');
  });
  it('says why an attempt has no session', () => {
    expect(noSessionWord(attempt({ sessions: [link()] }))).to.equal(null);
    expect(noSessionWord(attempt({ sessions: [], source: 'report', status: 'failed' }))).to.equal(
      'From the report only',
    );
    expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'not_run' }))).to.equal(
      'Never got a device',
    );
    expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'unknown' }))).to.equal(
      'No session',
    );
  });
  it('cuts a failure message at 4000 characters and leaves markup as text', () => {
    expect(boundedMessage(null)).to.equal(null);
    const cut = boundedMessage('x'.repeat(5000))!;
    expect(cut).to.have.length(4001);
    expect(cut.endsWith('…')).to.equal(true);
    expect(boundedMessage('<b>bold</b>')).to.equal('<b>bold</b>');
  });
  it("trims the search and cuts it to the Hub's 100 characters", () => {
    expect(testQuery('  Login ')).to.equal('Login');
    expect(testQuery('a'.repeat(150))).to.have.length(100);
  });
});

describe("The build page's Result card (resultCard)", () => {
  const tests = {
    total: 10,
    passed: 10,
    failed: 0,
    skipped: 0,
    notRun: 0,
    running: 0,
    unknown: 0,
    flaky: 0,
  };

  it('reports the tests when they have a verdict, and the sessions on one quiet line', () => {
    const card = resultCard({ total: 12, passed: 10, failed: 2, running: 0, tests });
    expect(card).to.include({ byTests: true, done: 10, of: 'of 10 tests finished', rate: 100 });
    expect(card.counts).to.deep.equal([
      { label: 'Passed', value: 10 },
      { label: 'Failed', value: 0 },
      { label: 'Running', value: 0 },
    ]);
    expect(card.sessions).to.equal('Sessions: 10 passed, 2 failed, 0 running');
    expect(card.bar).to.deep.equal({ passed: 10, failed: 0, running: 0, total: 10 });
  });

  it('counts skipped, not run and unknown tests as no verdict, and leaves them out of the rate', () => {
    const card = resultCard({
      total: 3,
      passed: 3,
      failed: 0,
      running: 0,
      tests: { ...tests, total: 4, passed: 2, failed: 1, skipped: 1 },
    });
    expect(card.rate).to.equal(67);
    expect(card.counts.at(-1)).to.deep.equal({ label: 'No verdict', value: 1 });
  });

  it('reports the sessions for a build with no test verdict', () => {
    for (const t of [null, undefined, { ...tests, total: 2, passed: 0, skipped: 2 }]) {
      const card = resultCard({ total: 12, passed: 10, failed: 2, running: 0, tests: t });
      expect(card).to.include({
        byTests: false,
        done: 12,
        of: 'of 12 sessions finished',
        rate: 83,
      });
      expect(card.sessions).to.equal(null);
    }
  });
});

describe('A failed session under a passed test (failedSessionNote)', () => {
  it('says the test passed, and says nothing for any other pair', () => {
    expect(failedSessionNote('passed', 'failed')).to.contain('The test passed');
    expect(failedSessionNote('failed', 'failed')).to.equal(null);
    expect(failedSessionNote('passed', 'passed')).to.equal(null);
    expect(failedSessionNote('passed', null)).to.equal(null);
  });
});
