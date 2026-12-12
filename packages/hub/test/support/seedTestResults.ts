/**
 * Seeds a scratch Hub with builds for checking the History page's test results by eye
 * (docs/superpowers/plans/2026-12-07-test-results-dashboard.md, Task 6). A script, not a spec:
 * mocha never runs it. Never point it at a Hub that matters: it enrolls a fake Node with two
 * fake phones (`seed-pixel`, `seed-iphone`) and runs sessions on them.
 *
 * Builds it makes:
 *   demo-tests        CI information; REST test windows on one Android session (passed, failed,
 *                     flaky, a test named `failed`), matching `test` timeline rows; a two-phone
 *                     test (`Chat#sendsAndReceives`, sender and receiver); a JSON report with a
 *                     512-character test id and a 4000-character message
 *   demo-report-only  CI information and a JSON report only: no session
 *   demo-plain        one session and no test case
 *
 * Run it against a fresh database (a rerun on the same one adds more sessions and enrolls
 * another Node). From the repository root, in one shell:
 *
 *   docker run -d --rm --name xenon-testdash-pg -e POSTGRES_PASSWORD=test -p 54331:5432 postgres:16-alpine
 *   until docker exec xenon-testdash-pg pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do :; done
 *   export DATABASE_URL=postgresql://postgres:test@localhost:54331/postgres
 *   export XENON_API_KEY=xk_$(openssl rand -hex 16) XENON_NODE_TOKEN=$(openssl rand -hex 16)
 *   pnpm --filter @xenon-device-management/core exec prisma migrate deploy && pnpm build
 *   XENON_PORT=4793 node packages/hub/dist/index.js > "${TMPDIR:-/tmp}/xenon-testdash-hub.log" 2>&1 &
 *   curl -s --retry 30 --retry-connrefused --retry-delay 1 -o /dev/null http://localhost:4793/xenon/health
 *   XENON_HUB=http://localhost:4793 pnpm --filter @xenon-device-management/hub exec ts-node test/support/seedTestResults.ts
 *
 * Sign in to the dashboard with "Use an API key instead" and $XENON_API_KEY. Afterwards: stop the
 * Hub, then `docker rm -f -v xenon-testdash-pg`.
 */
import { disconnectDb, getDbClient } from '@xenon-device-management/core';
import { CommandTimeline, type TimelineCursor } from '../../src/automation/CommandTimeline';
import { ALL_COMMANDS, FakeNode } from './FakeNode';

const HUB = (process.env.XENON_HUB ?? '').replace(/\/+$/, '');
const KEY = process.env.XENON_API_KEY ?? '';
const NODE_TOKEN = process.env.XENON_NODE_TOKEN ?? '';
const V1 = `${HUB}/xenon/api/v1`;

const ANDROID = 'seed-pixel';
const IPHONE = 'seed-iphone';
const BUILDS = ['demo-tests', 'demo-report-only', 'demo-plain'] as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One call with the key; throws on any status not expected, with the answer's body. */
async function call(
  method: string,
  path: string,
  options: { body?: unknown; expect?: number[]; contentType?: string } = {},
): Promise<any> {
  const headers: Record<string, string> = { 'x-xenon-api-key': KEY };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const res = await fetch(`${V1}${path}`, { method, headers, body });
  const text = await res.text();
  if (!(options.expect ?? [200]).includes(res.status)) {
    throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 500)}`);
  }
  return text ? JSON.parse(text) : null;
}

const q = (build: string) => `name=${encodeURIComponent(build)}`;

/** Waits until the device is free and reachable again (after its cleanup). */
async function untilAvailable(udid: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'not listed';
  while (Date.now() < deadline) {
    const devices: any[] = await call('GET', '/devices');
    const device = devices.find((d) => d.udid === udid);
    if (device) last = `${device.state}/${device.connectionState}`;
    if (device?.state === 'AVAILABLE' && device.connectionState === 'CONNECTED') return;
    await sleep(500);
  }
  throw new Error(`${udid} did not become AVAILABLE in ${timeoutMs} ms (last: ${last})`);
}

/** A lease-only session on one device, granted at once (201), or the script stops. */
async function startSession(udid: string, capabilities: Record<string, unknown>): Promise<string> {
  const outcome = await call('POST', '/sessions', {
    body: { capabilities: { 'xenon:udids': [udid], ...capabilities }, waitMs: 30_000 },
    expect: [201],
  });
  return outcome.sessionId;
}

async function endSession(sessionId: string): Promise<void> {
  await call('DELETE', `/sessions/${sessionId}`, { expect: [200, 204] });
}

/**
 * One session's test windows through REST, each start and end matched by a `test` timeline row at
 * the instant the Hub stored (REST writes none; `xenon: startTest` would).
 */
class Windows {
  private readonly db = getDbClient() as any;

  constructor(
    private readonly timeline: CommandTimeline,
    private readonly cursor: TimelineCursor,
    private readonly sessionId: string,
  ) {}

  static async open(timeline: CommandTimeline, sessionId: string): Promise<Windows> {
    const db = getDbClient() as any;
    const request = await db.sessionRequest.findUnique({
      where: { id: sessionId },
      select: { organizationId: true },
    });
    if (!request) throw new Error(`no session_requests row for ${sessionId}`);
    const cursor = timeline.cursor(request.organizationId, sessionId);
    // After any row already there: a repeated seq would be dropped without a word.
    const newest = await db.sessionCommand.findFirst({
      where: { sessionId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    cursor.nextSeq = newest ? newest.seq + 1 : 0;
    return new Windows(timeline, cursor, sessionId);
  }

  async start(testCase: string, suite: string | null = null): Promise<string> {
    const { testCaseId } = await call('POST', `/sessions/${this.sessionId}/test-cases/start`, {
      body: suite ? { testCase, suite } : { testCase },
    });
    const link = await this.window(testCaseId);
    this.timeline.record(this.cursor, {
      kind: 'test',
      name: testCase.slice(0, 200),
      detail: suite,
      startedAt: link.fromAt,
      durationMs: 0,
    });
    await sleep(300);
    return testCaseId;
  }

  async end(
    testCaseId: string,
    status: 'passed' | 'failed' | 'skipped',
    message?: string,
  ): Promise<void> {
    await call('POST', `/sessions/${this.sessionId}/test-cases/end`, {
      body: message ? { status, message } : { status },
    });
    const link = await this.window(testCaseId);
    if (!link.toAt) throw new Error(`the window of ${testCaseId} did not close`);
    this.timeline.record(this.cursor, {
      kind: 'test',
      name: status,
      startedAt: link.toAt,
      durationMs: 0,
    });
    await sleep(300);
  }

  note(name: string, message: string): void {
    this.timeline.record(this.cursor, {
      kind: 'note',
      name,
      message,
      startedAt: new Date(),
      durationMs: 0,
    });
  }

  /** The newest window of a test case on this session, as the Hub stamped it. */
  private async window(testCaseId: string): Promise<{ fromAt: Date; toAt: Date | null }> {
    const link = await this.db.testCaseSession.findFirst({
      where: { sessionId: this.sessionId, testCaseId, fromAt: { not: null } },
      orderBy: { fromAt: 'desc' },
      select: { fromAt: true, toAt: true },
    });
    if (!link) throw new Error(`no window of ${testCaseId} on ${this.sessionId}`);
    return link;
  }

  /** Writes the rows and checks they all arrived (a failed write is only logged by the timeline). */
  async flush(): Promise<void> {
    await this.timeline.flush();
    const stored = await this.db.sessionCommand.count({ where: { sessionId: this.sessionId } });
    if (stored < this.cursor.nextSeq) {
      throw new Error(
        `${this.sessionId}: ${stored} timeline rows stored, ${this.cursor.nextSeq} written`,
      );
    }
  }
}

/** A test id of exactly 512 characters with no space to break at. */
function longTestId(): string {
  const id = 'Reports.Exports#exportsEveryColumnOfTheQuarterlyLedgerWithoutLosingPrecision_'.repeat(
    8,
  );
  return id.slice(0, 512);
}

/** A failure message of exactly 4000 characters over many lines, like a stack trace. */
function longMessage(): string {
  const lines = [
    'java.lang.AssertionError: expected the exported ledger to hold 1204 rows but it held 1203',
  ];
  for (let i = 0; lines.join('\n').length < 4000; i++) {
    lines.push(
      `    at com.example.reports.LedgerExporter$Writer.writeRow(LedgerExporter.kt:${100 + i})`,
    );
  }
  return lines.join('\n').slice(0, 4000);
}

async function seedTests(timeline: CommandTimeline): Promise<void> {
  const build = 'demo-tests';
  await call('PUT', `/builds/info?${q(build)}`, {
    body: {
      commit: 'a1b2c3d4e5f6',
      branch: 'main',
      pullRequest: 184,
      repository: 'acme/app',
      runUrl: 'https://ci.example.com/runs/1',
      provider: 'GitHub Actions',
    },
  });

  // One Android session, its tests marked through REST.
  const android = await startSession(ANDROID, { platformName: 'Android', 'xenon:build': build });
  const windows = await Windows.open(timeline, android);
  const signsIn = await windows.start('Login#signsIn', 'Login');
  await windows.end(signsIn, 'passed');
  const rejects = await windows.start('Login#rejectsBadPassword', 'Login');
  await windows.end(
    rejects,
    'failed',
    [
      'Expected an error banner after a wrong password',
      'Found: the home screen (user signed in)',
      'Step: tap "Sign in" with password "wrong"',
    ].join('\n'),
  );
  const cartFirst = await windows.start('Cart#addsItem', 'Cart');
  await windows.end(cartFirst, 'failed', 'The cart badge still read 0 after 5 s');
  const cartAgain = await windows.start('Cart#addsItem', 'Cart');
  await windows.end(cartAgain, 'passed');
  windows.note('failed', 'a note the test wrote, named failed: not a verdict');
  await sleep(300);
  const named = await windows.start('failed');
  await windows.end(named, 'skipped');
  await windows.flush();
  await endSession(android);
  await untilAvailable(ANDROID);

  // One test on two phones, side by side: the receiver joins the sender's running test.
  const sender = await startSession(ANDROID, {
    platformName: 'Android',
    'xenon:build': build,
    'xenon:testCase': 'Chat#sendsAndReceives',
    'xenon:suite': 'Chat',
    'xenon:role': 'sender',
  });
  const receiver = await startSession(IPHONE, {
    platformName: 'iOS',
    'xenon:build': build,
    'xenon:testCase': 'Chat#sendsAndReceives',
    'xenon:suite': 'Chat',
    'xenon:role': 'receiver',
  });
  await sleep(1_000);
  await endSession(receiver);
  await endSession(sender);
  await untilAvailable(ANDROID);
  await untilAvailable(IPHONE);

  await call('POST', `/builds/test-results?${q(build)}&variant=android`, {
    body: {
      format: 'json',
      tests: [
        { testCase: 'Login#signsIn', suite: 'Login', status: 'passed' },
        { testCase: 'Api#health', suite: 'Api', status: 'skipped' },
        {
          testCase: 'Api#version',
          suite: 'Api',
          status: 'failed',
          message: 'GET /version answered 503 Service Unavailable',
        },
        { testCase: longTestId(), suite: 'Reports', status: 'failed', message: longMessage() },
      ],
    },
  });
}

async function seedReportOnly(): Promise<void> {
  const build = 'demo-report-only';
  await call('PUT', `/builds/info?${q(build)}`, { body: { branch: 'release' } });
  await call('POST', `/builds/test-results?${q(build)}`, {
    body: {
      format: 'json',
      tests: [
        { testCase: 'Smoke#launches', suite: 'Smoke', status: 'passed' },
        {
          testCase: 'Smoke#opensSettings',
          suite: 'Smoke',
          status: 'failed',
          message: 'Settings did not open within 10 s',
        },
        { testCase: 'Smoke#darkMode', suite: 'Smoke', status: 'skipped' },
      ],
    },
  });
}

async function seedPlain(): Promise<void> {
  const session = await startSession(ANDROID, {
    platformName: 'Android',
    'xenon:build': 'demo-plain',
  });
  await sleep(500);
  await endSession(session);
  await untilAvailable(ANDROID);
}

/** What the browser check relies on, read back through the API. */
async function check(): Promise<void> {
  const fail = (what: string) => {
    throw new Error(`seeded data is not as expected: ${what}`);
  };
  const listed: any = await call('GET', '/builds?limit=50');
  const items: any[] = listed.builds;
  for (const name of BUILDS) {
    if (!items.some((b) => b.name === name)) fail(`${name} is not in GET /builds`);
  }

  const tests: any = await call('GET', `/builds/test-cases?${q('demo-tests')}&limit=200`);
  const rows: any[] = tests.tests;
  const row = (id: string) => rows.find((r) => r.testCase === id) ?? fail(`${id} is missing`);
  const cart = row('Cart#addsItem').variants[0];
  if (cart.status !== 'passed' || !cart.flaky || cart.attempts.length !== 2) {
    fail('Cart#addsItem is not passed, flaky, with 2 attempts');
  }
  const chat = row('Chat#sendsAndReceives');
  const chatSessions = chat.variants.flatMap((v: any) =>
    v.attempts.flatMap((a: any) => a.sessions),
  );
  if (chat.variants.length !== 1 || chatSessions.length !== 2) {
    fail('Chat#sendsAndReceives is not one test with two sessions');
  }
  if (row(longTestId()).variants[0].attempts[0].message?.length !== 4000) {
    fail('the long message was not kept whole');
  }
  for (const id of [
    'Login#signsIn',
    'Login#rejectsBadPassword',
    'failed',
    'Api#health',
    'Api#version',
  ]) {
    row(id);
  }

  const reportOnly: any = await call('GET', `/builds/test-cases?${q('demo-report-only')}`);
  if (reportOnly.tests.length !== 3) {
    fail('demo-report-only does not hold 3 tests');
  }
  const plain: any = await call('GET', `/builds/by-name?${q('demo-plain')}`);
  if (plain.tests !== null && plain.tests !== undefined) fail('demo-plain has tests');
}

async function main(): Promise<void> {
  if (!HUB || !KEY || !NODE_TOKEN || !process.env.DATABASE_URL) {
    throw new Error('set XENON_HUB, XENON_API_KEY, XENON_NODE_TOKEN and DATABASE_URL');
  }
  const node = new FakeNode(`${HUB.replace(/^http/, 'ws')}/ws/nodes`);
  await node.connect({
    name: 'seed-node',
    enrollmentToken: NODE_TOKEN,
    supportedCommands: ALL_COMMANDS,
  });
  node.inventory([
    { udid: ANDROID, platform: 'android', name: 'Seed Pixel', model: 'Pixel 8', os_version: '14' },
    { udid: IPHONE, platform: 'ios', name: 'Seed iPhone', model: 'iPhone 15', os_version: '17.5' },
  ]);
  node.heartbeat();
  const heartbeat = setInterval(() => node.heartbeat(), 30_000);
  const timeline = new CommandTimeline(getDbClient());
  try {
    await untilAvailable(ANDROID);
    await untilAvailable(IPHONE);
    await seedTests(timeline);
    await seedReportOnly();
    await seedPlain();
    await check();
    for (const name of BUILDS) console.log(name);
  } finally {
    clearInterval(heartbeat);
    await timeline.flush();
    await node.disconnect();
    await disconnectDb();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
