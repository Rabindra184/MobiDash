/**
 * Reads a JUnit XML report (wdio, Surefire, pytest, ...) into the tests it reports. Pure: no I/O.
 * The byte-size limit of an upload belongs to the route; this module bounds what a document can
 * make it do (entries, nesting) and refuses anything that could expand entities.
 */
// Loaded without its type declarations: they pull in the browser's DOM library, which changes
// how the whole program reads `fetch` and `Buffer` (the same as healing/locatorMatch.ts).
const { DOMParser } = require('@xmldom/xmldom') as { DOMParser: new (options?: any) => any };

export interface ReportedTest {
  testCase: string;
  suite: string | null;
  status: 'passed' | 'failed' | 'skipped';
  startedAt: Date | null;
  durationMs: number | null;
  message: string | null;
}

export type ReportErrorCode = 'not_junit' | 'too_many' | 'too_deep';

export class ReportError extends Error {
  constructor(
    readonly code: ReportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReportError';
  }
}

export const MAX_TESTS = 5000;
export const MAX_DEPTH = 16;
const MAX_MESSAGE = 4000;

const RERUN_TAGS = new Set(['flakyFailure', 'flakyError', 'rerunFailure', 'rerunError']);

function cutMessage(text: string): string {
  if (text.length <= MAX_MESSAGE) return text;
  let end = MAX_MESSAGE;
  // A cut between the halves of a surrogate pair would leave a lone high surrogate.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** The element's `message` attribute, else its text; null when it has neither. */
function messageOf(el: any): string | null {
  const attr = el.getAttribute('message');
  if (attr) return cutMessage(attr);
  const text = ((el.textContent as string | null) ?? '').trim();
  return text ? cutMessage(text) : null;
}

function millisOf(value: string | null | undefined): number | null {
  if (value == null || !/^\s*\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(value)) return null;
  const ms = Math.round(Number(value) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

function dateOf(value: string | null | undefined): Date | null {
  if (!value) return null;
  const v = value.trim();
  // pytest writes no zone; reading it in the Hub's own zone would make the same file mean
  // different times on different machines, so a zone-less timestamp is UTC.
  const zoned = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)
    ? `${v.replace(' ', 'T')}Z`
    : v;
  const t = Date.parse(zoned);
  return Number.isNaN(t) ? null : new Date(t);
}

function children(el: any): any[] {
  const out: any[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) out.push(n);
  return out;
}

export function parseJUnit(xml: string): ReportedTest[] {
  if (typeof xml !== 'string' || xml.trim() === '') {
    throw new ReportError('not_junit', 'The report is not text');
  }
  // Before any parsing: a DTD is the only way to declare entities, and nothing here needs one.
  if (/<!\s*(doctype|entity)/i.test(xml)) {
    throw new ReportError('not_junit', 'A JUnit report with a DOCTYPE or ENTITY is refused');
  }

  let broken = false;
  let doc: any;
  try {
    doc = new DOMParser({
      errorHandler: {
        // xmldom only warns about a mismatched end tag, which a report must not have.
        warning: () => (broken = true),
        error: () => (broken = true),
        fatalError: () => (broken = true),
      },
    }).parseFromString(xml, 'text/xml');
  } catch {
    broken = true;
  }
  const root = broken ? null : doc?.documentElement;
  if (!root || (root.tagName !== 'testsuites' && root.tagName !== 'testsuite')) {
    throw new ReportError(
      'not_junit',
      'The report is not a JUnit testsuites or testsuite document',
    );
  }

  const out: ReportedTest[] = [];
  const push = (t: ReportedTest) => {
    if (out.length >= MAX_TESTS) {
      throw new ReportError('too_many', `A report may hold at most ${MAX_TESTS} test results`);
    }
    out.push(t);
  };

  const readCase = (el: any, suite: string | null, suiteStart: Date | null) => {
    const name = el.getAttribute('name') ?? '';
    const classname = el.getAttribute('classname');
    const testCase = classname ? `${classname}#${name}` : name;
    const startedAt = dateOf(el.getAttribute('timestamp')) ?? suiteStart;
    const base = { testCase, suite, startedAt };

    let failure: any = null;
    let skipped = false;
    for (const child of children(el)) {
      if (RERUN_TAGS.has(child.tagName)) {
        push({
          ...base,
          status: 'failed',
          durationMs: millisOf(child.getAttribute('time')),
          message: messageOf(child),
        });
      } else if (child.tagName === 'failure' || child.tagName === 'error') {
        failure ??= child;
      } else if (child.tagName === 'skipped') {
        skipped = true;
      }
    }
    const durationMs = millisOf(el.getAttribute('time'));
    if (failure) push({ ...base, status: 'failed', durationMs, message: messageOf(failure) });
    else if (skipped) push({ ...base, status: 'skipped', durationMs, message: null });
    else push({ ...base, status: 'passed', durationMs, message: null });
  };

  // `levels` counts testsuite elements entered; the testsuites root is 0.
  const enterSuite = (el: any, levels: number, outer: string | null, outerStart: Date | null) => {
    if (levels > MAX_DEPTH) {
      throw new ReportError('too_deep', `Test suites nest at most ${MAX_DEPTH} levels`);
    }
    // An unnamed suite keeps the nearest named one; its own timestamp still wins for its cases.
    const suite = el.getAttribute('name') || outer;
    const start = dateOf(el.getAttribute('timestamp')) ?? outerStart;
    for (const child of children(el)) {
      if (child.tagName === 'testsuite') enterSuite(child, levels + 1, suite, start);
      else if (child.tagName === 'testcase') readCase(child, suite, start);
    }
  };

  if (root.tagName === 'testsuite') {
    enterSuite(root, 1, null, null);
  } else {
    for (const child of children(root)) {
      if (child.tagName === 'testsuite') enterSuite(child, 1, null, null);
    }
  }
  return out;
}
