/**
 * What the build page's test results say, as words and rules. Pure (no React, no
 * `primitives.tsx`) so the Hub's mocha can test it: test/dashboard/web-test-results.spec.ts.
 */
import type { Tone } from './enrollmentModel';
import type { BuildInfo, TestCounts } from './runModel';
import type { TestAttempt, TestRow, TestSessionLink, TestVariant } from './types';

/** The longest search the Hub's Tests list takes (`TEST_QUERY_MAX` there). */
export const TEST_QUERY_MAX = 100;

export const testQuery = (raw: string): string => raw.trim().slice(0, TEST_QUERY_MAX);

const VERDICT_WORDS: Record<string, { word: string; tone: Tone }> = {
  passed: { word: 'Passed', tone: 'ok' },
  failed: { word: 'Failed', tone: 'error' },
  skipped: { word: 'Skipped', tone: 'off' },
  not_run: { word: 'Not run', tone: 'warn' },
  running: { word: 'Running', tone: 'busy' },
  unknown: { word: 'No verdict', tone: 'off' },
};

/** A verdict the Hub sends; one this dashboard does not know is shown in its own words. */
export function verdictOf(status: string): { word: string; tone: Tone } {
  const known = VERDICT_WORDS[status];
  if (known) return known;
  const text = status.replace(/_/g, ' ');
  return { word: text.charAt(0).toUpperCase() + text.slice(1), tone: 'off' };
}

/** The Tests list's filter, failed first. Flaky is a mark, so it is not one. */
export const TEST_STATUS_FILTERS: [string, string][] = [
  ['', 'All'],
  ['failed', 'Failed'],
  ['unknown', 'No verdict'],
  ['not_run', 'Not run'],
  ['running', 'Running'],
  ['skipped', 'Skipped'],
  ['passed', 'Passed'],
];

const COUNT_ORDER: { key: keyof TestCounts; word: string; tone: Tone }[] = [
  { key: 'failed', word: 'failed', tone: 'error' },
  { key: 'flaky', word: 'flaky', tone: 'warn' },
  { key: 'running', word: 'running', tone: 'busy' },
  { key: 'notRun', word: 'not run', tone: 'warn' },
  { key: 'passed', word: 'passed', tone: 'ok' },
  { key: 'skipped', word: 'skipped', tone: 'off' },
  { key: 'unknown', word: 'no verdict', tone: 'off' },
];

/** The non-zero counts of a build header. Flaky is listed beside the verdicts, never summed in. */
export const testCountParts = (
  t: TestCounts,
): { key: keyof TestCounts; count: number; word: string; tone: Tone }[] =>
  COUNT_ORDER.filter((p) => t[p.key] > 0).map((p) => ({ ...p, count: t[p.key] }));

export const testTotalWord = (total: number): string =>
  `${total} test result${total === 1 ? '' : 's'}`;

/**
 * A run URL is a link only when it is the shape the Hub stores (`buildInfoOf`,
 * src/testcases/identity.ts): at most 2000 characters, parseable, https, no user or password.
 * An older Hub row may hold anything else.
 */
export function safeRunUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  return raw;
}

export const runLinkText = (provider?: string): string => (provider ? `${provider} run` : 'CI run');

export const shortCommit = (sha: string): string => sha.slice(0, 7);

export function sourceParts(info: BuildInfo | null | undefined): {
  key: 'branch' | 'commit' | 'pullRequest' | 'repository';
  text: string;
  title?: string;
  mono: boolean;
}[] {
  if (!info) return [];
  const parts: ReturnType<typeof sourceParts> = [];
  if (info.branch) parts.push({ key: 'branch', text: info.branch, mono: true });
  if (info.commit) {
    parts.push({ key: 'commit', text: shortCommit(info.commit), title: info.commit, mono: true });
  }
  if (info.pullRequest != null) {
    parts.push({ key: 'pullRequest', text: `#${info.pullRequest}`, mono: false });
  }
  if (info.repository) parts.push({ key: 'repository', text: info.repository, mono: true });
  return parts;
}

/**
 * Appends a page to what is shown. A test whose verdict changed while "Show more" was pressed
 * can come back on the next page; the copy already shown stays, so it is listed once.
 */
export function mergeTestPages(shown: TestRow[], page: TestRow[]): TestRow[] {
  const seen = new Set(shown.map((r) => r.testCase));
  return [...shown, ...page.filter((r) => !seen.has(r.testCase))];
}

export const newestAttempt = (v: TestVariant): TestAttempt | null =>
  v.attempts.length > 0 ? v.attempts[v.attempts.length - 1] : null;

export const attemptsWord = (n: number): string | null => (n > 1 ? `${n} attempts` : null);

/** Every attempt before the newest, newest first (the expanded row's "Earlier attempts"). */
export const earlierAttempts = (v: TestVariant): TestAttempt[] => v.attempts.slice(0, -1).reverse();

/**
 * A linked session's platform as the dashboard's badge knows it. The Hub stores what the session
 * said (`ANDROID`, `iOS`, ...); anything else gets no badge rather than a wrong one.
 */
export function linkPlatform(raw: string | null): 'android' | 'ios' | null {
  const p = raw?.toLowerCase();
  return p === 'android' || p === 'ios' ? p : null;
}

/** The open button's words: at the test's start when the link has a window. */
export const openWord = (link: TestSessionLink): string =>
  link.from ? 'Open at test start' : 'Open session';

/** Why an attempt links to no session, or null when it links to one. */
export function noSessionWord(a: TestAttempt): string | null {
  if (a.sessions.length > 0) return null;
  if (a.source === 'report') return 'From the report only';
  if (a.status === 'not_run') return 'Never got a device';
  return 'No session';
}

const MESSAGE_MAX = 4000;

/** A failure message cut at the Hub's bound; callers render it as text, never markup. */
export const boundedMessage = (m: string | null): string | null =>
  m == null ? null : m.length > MESSAGE_MAX ? `${m.slice(0, MESSAGE_MAX)}…` : m;

/**
 * The build page's Result card. A build with tests that have a verdict (`passed` or `failed`)
 * reports them, the same ones its header verdict comes from; its sessions go to one quiet line,
 * since a suite may end a session as failed on purpose. Any other build reports its sessions.
 */
export interface ResultCard {
  byTests: boolean;
  /** Finished: tests with a verdict, or sessions that passed or failed. */
  done: number;
  /** "of 10 tests finished" / "of 12 sessions finished". */
  of: string;
  /** Passed, Failed, Running, and No verdict when there are any, in this order. */
  counts: { label: 'Passed' | 'Failed' | 'Running' | 'No verdict'; value: number }[];
  /** Whole percent of finished ones that passed; null when none finished. */
  rate: number | null;
  bar: { passed: number; failed: number; running: number; total: number };
  /** The sessions beside a test card; null when the card is the sessions. */
  sessions: string | null;
}

interface CardBuild {
  total: number;
  passed: number;
  failed: number;
  running: number;
  tests?: TestCounts | null;
}

const pct = (passed: number, failed: number): number | null =>
  passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null;

export function resultCard(b: CardBuild): ResultCard {
  const t = b.tests;
  if (t && t.passed + t.failed > 0) {
    const noVerdict = t.skipped + t.notRun + t.unknown;
    return {
      byTests: true,
      done: t.passed + t.failed,
      of: `of ${t.total} ${t.total === 1 ? 'test' : 'tests'} finished`,
      counts: [
        { label: 'Passed', value: t.passed },
        { label: 'Failed', value: t.failed },
        { label: 'Running', value: t.running },
        ...(noVerdict > 0 ? [{ label: 'No verdict' as const, value: noVerdict }] : []),
      ],
      rate: pct(t.passed, t.failed),
      bar: { passed: t.passed, failed: t.failed, running: t.running, total: t.total },
      sessions: `Sessions: ${b.passed} passed, ${b.failed} failed, ${b.running} running`,
    };
  }
  return {
    byTests: false,
    done: b.passed + b.failed,
    of: `of ${b.total} sessions finished`,
    counts: [
      { label: 'Passed', value: b.passed },
      { label: 'Failed', value: b.failed },
      { label: 'Running', value: b.running },
    ],
    rate: pct(b.passed, b.failed),
    bar: { passed: b.passed, failed: b.failed, running: b.running, total: b.total },
    sessions: null,
  };
}

/**
 * A line for a session that ended failed under a test that passed, so that reads as what it is
 * (the report decides, ADR-0061) and not as a contradiction; null for any other pair.
 */
export const failedSessionNote = (
  attemptStatus: string,
  sessionStatus: string | null,
): string | null =>
  attemptStatus === 'passed' && sessionStatus === 'failed'
    ? 'The test passed; this session ended failed, which the test did not count against itself.'
    : null;
