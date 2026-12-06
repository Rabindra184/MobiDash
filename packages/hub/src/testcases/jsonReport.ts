/**
 * Reads the JSON form of a test report (`POST /xenon/api/v1/builds/test-results`, the shape a
 * reporter would send): `{ format?: 'json', variant?, suite?, tests: [...] }`. Pure: no I/O.
 *
 * Every field read is checked strictly; a refusal names the field by its path (`tests[3].status`)
 * and never repeats the value. NUL is removed from text (Postgres text refuses it); the message is
 * cut to 4000 characters like `endTest`'s, while an id, suite or variant over its limit is refused,
 * since a cut id would name another test. Unknown fields are ignored.
 */
import { MAX_TESTS, type ReportedTest } from './junit';

export type JsonReportedTest = ReportedTest & { variant: string | null; attempt?: number };

export class JsonReportError extends Error {
  constructor(
    readonly code: 'invalid_report' | 'too_many',
    message: string,
  ) {
    super(message);
    this.name = 'JsonReportError';
  }
}

const TEST_ID_MAX = 512;
const SUITE_MAX = 200;
const VARIANT_MAX = 100;
const MESSAGE_MAX = 4000;
const MAX_INT4 = 2_147_483_647;
const MAX_ATTEMPT = 10_000;
const STATUSES = ['passed', 'failed', 'skipped'] as const;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const noNul = (text: string) => (text.includes('\u0000') ? text.split('\u0000').join('') : text);

const refuse = (message: string): never => {
  throw new JsonReportError('invalid_report', message);
};

/** A label: trimmed, NUL removed; null when absent or empty; refused when not text or too long. */
function label(value: unknown, max: number, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') refuse(`${path} must be a string`);
  const text = noNul(value as string).trim();
  if (text.length > max) refuse(`${path} must be at most ${max} characters`);
  return text.length > 0 ? text : null;
}

/** Cut to `max` UTF-16 units, never in the middle of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function wholeNumber(value: unknown, min: number, max: number, path: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    refuse(`${path} must be a whole number from ${min} to ${max}`);
  }
  return value as number;
}

/** With its zone: a reporter knows it, and a zone-less time would mean another instant elsewhere. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function time(value: unknown, path: string): Date | null {
  if (value === undefined || value === null) return null;
  const d = typeof value === 'string' && ISO_TIME.test(value) ? new Date(value) : null;
  if (!d || Number.isNaN(d.getTime())) refuse(`${path} must be an ISO 8601 time with its zone`);
  return d;
}

function readTest(raw: unknown, i: number, suite: string | null): JsonReportedTest {
  const at = `tests[${i}]`;
  if (!isObject(raw)) refuse(`${at} must be an object`);
  const t = raw as Record<string, unknown>;
  const testCase = label(t.testCase, TEST_ID_MAX, `${at}.testCase`);
  if (testCase === null) refuse(`${at}.testCase must be a non-empty string`);
  const status = STATUSES.find((s) => s === t.status);
  if (!status) refuse(`${at}.status must be passed, failed or skipped`);
  let message: string | null = null;
  if (t.message !== undefined && t.message !== null) {
    if (typeof t.message !== 'string') refuse(`${at}.message must be a string`);
    const text = cut(noNul(t.message as string), MESSAGE_MAX);
    message = text.length > 0 ? text : null;
  }
  const attempt = wholeNumber(t.attempt, 1, MAX_ATTEMPT, `${at}.attempt`);
  return {
    testCase: testCase!,
    suite: label(t.suite, SUITE_MAX, `${at}.suite`) ?? suite,
    status: status!,
    startedAt: time(t.startedAt, `${at}.startedAt`),
    durationMs: wholeNumber(t.durationMs, 0, MAX_INT4, `${at}.durationMs`) ?? null,
    message,
    variant: label(t.variant, VARIANT_MAX, `${at}.variant`),
    ...(attempt !== undefined && { attempt }),
  };
}

export function readJsonReport(body: unknown): {
  variant: string | null;
  tests: JsonReportedTest[];
} {
  if (!isObject(body)) refuse('The report must be a JSON object');
  const b = body as Record<string, unknown>;
  if (b.format !== undefined && b.format !== 'json') refuse('format must be json');
  if (!Array.isArray(b.tests)) refuse('tests must be an array');
  const list = b.tests as unknown[];
  if (list.length > MAX_TESTS) {
    throw new JsonReportError('too_many', `A report may hold at most ${MAX_TESTS} test results`);
  }
  const variant = label(b.variant, VARIANT_MAX, 'variant');
  const suite = label(b.suite, SUITE_MAX, 'suite');
  return { variant, tests: list.map((raw, i) => readTest(raw, i, suite)) };
}
