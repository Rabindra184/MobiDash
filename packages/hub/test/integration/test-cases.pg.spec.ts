/**
 * Test cases made from sessions (docs/superpowers/specs/2026-12-06-test-case-results-design.md):
 * grouping into attempts, windows, and the verdict worked out without a report, against a real
 * Postgres. Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import * as sinon from 'sinon';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import type { TestRef } from '../../src/testcases/identity';
import { TestCaseService, buildIdFor, testCaseKey } from '../../src/testcases/TestCaseService';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const A = DEFAULT_ORG_ID;
const B = 'org_testcases_b';
const T0 = new Date('2026-12-06T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const ref = (testCase: string, extra: Partial<TestRef> = {}): TestRef => ({
  testCase,
  suite: null,
  role: null,
  variant: null,
  ...extra,
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Test cases from sessions (real Postgres)',
  function () {
    this.timeout(120_000);
    let testDb: TestDb;
    let db: any;
    let cases: TestCaseService;

    before(async () => {
      testDb = createTestDb('test_cases_test');
      db = testDb.db;
      cases = new TestCaseService({ db });
      await db.organization.upsert({
        where: { id: B },
        create: { id: B, name: 'B', slug: 'testcases-b' },
        update: {},
      });
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.testCaseSession.deleteMany();
      await db.testCase.deleteMany();
      await db.session.deleteMany();
      await db.build.deleteMany();
    });

    /** A running session as SessionHistory writes one, in `build` when named. */
    async function session(
      id: string,
      o: { org?: string; build?: string; platform?: string; manual?: boolean } = {},
    ): Promise<{ orgId: string; sessionId: string; buildId: string | null; platform: string }> {
      const org = o.org ?? A;
      const buildId = o.build ? buildIdFor(org, o.build) : null;
      if (o.build) {
        await db.build.upsert({
          where: { id: buildId },
          create: { id: buildId, name: o.build, organizationId: org },
          update: {},
        });
      }
      const platform = o.platform ?? 'android';
      await db.session.create({
        data: {
          id,
          organizationId: org,
          buildId,
          status: 'running',
          desiredCapabilities: '{}',
          sessionCapabilities: '{}',
          nodeId: 'node-1',
          hasLiveVideo: false,
          startTime: T0,
          deviceUdid: `${id}-udid`,
          devicePlatform: platform,
          deviceVersion: '17',
          origin: o.manual ? 'manual' : 'test',
        },
      });
      return { orgId: org, sessionId: id, buildId, platform };
    }

    /** A link that may be skipped (the build's bound): null then. */
    const linkMaybe = (
      s: Awaited<ReturnType<typeof session>>,
      r: TestRef,
      service: TestCaseService = cases,
    ): Promise<{ testCaseId: string } | null> =>
      db.$transaction((tx: any) => service.linkSession(tx, s, r));
    const link = async (s: Awaited<ReturnType<typeof session>>, r: TestRef) =>
      (await linkMaybe(s, r))!;

    /** Ends a session as SessionHistory.ended does: the row closes, then its test cases settle. */
    const end = (
      s: { orgId: string; sessionId: string },
      result: 'success' | 'failed',
      when = at(5),
    ) =>
      db.$transaction(async (tx: any) => {
        await tx.session.update({
          where: { id: s.sessionId },
          data: { status: result, endTime: when },
        });
        await cases.sessionEnded(tx, s.orgId, s.sessionId, result, when);
      });

    const testCases = () =>
      db.testCase.findMany({
        orderBy: [{ testId: 'asc' }, { variant: 'asc' }, { attempt: 'asc' }],
        include: { sessions: { orderBy: { fromAt: 'asc' } } },
      });

    it('a whole-session link passes when its session passes', async () => {
      const s = await session('s1', { build: 'nightly' });
      const { testCaseId } = await link(s, ref('Login#works', { suite: 'smoke' }));

      let [tc] = await testCases();
      expect(tc).to.include({
        id: testCaseId,
        testId: 'Login#works',
        suite: 'smoke',
        variant: 'android',
        attempt: 1,
        status: 'running',
        source: 'session',
        buildId: buildIdFor(A, 'nightly'),
      });
      expect(tc.sessions).to.have.length(1);
      expect(tc.sessions[0]).to.include({
        sessionId: 's1',
        fromAt: null,
        toAt: null,
        status: null,
      });

      await end(s, 'success');
      [tc] = await testCases();
      expect(tc.status).to.equal('passed');
      expect(tc.endedAt?.toISOString()).to.equal(at(5).toISOString());
      expect(tc.durationMs).to.be.a('number');
    });

    it('a whole-session link fails when its session fails', async () => {
      const s = await session('s1', { build: 'nightly' });
      await link(s, ref('Login#works'));
      await end(s, 'failed');
      const [tc] = await testCases();
      expect(tc.status).to.equal('failed');
    });

    it('two sessions naming one test at the same time become one attempt with both roles', async () => {
      for (let round = 0; round < 5; round++) {
        const sender = await session(`send-${round}`, { build: 'nightly' });
        const receiver = await session(`recv-${round}`, { build: 'nightly' });
        const id = `Chat#delivers-${round}`;
        const [x, y] = await Promise.all([
          link(sender, ref(id, { role: 'sender' })),
          link(receiver, ref(id, { role: 'receiver' })),
        ]);
        expect(x.testCaseId).to.equal(y.testCaseId);
      }
      const rows = await testCases();
      expect(rows).to.have.length(5);
      for (const tc of rows) {
        expect(tc.attempt).to.equal(1);
        expect(tc.sessions.map((l: any) => l.role).sort()).to.deep.equal(['receiver', 'sender']);
      }
    });

    it('the same test on an Android and an iOS session is two results, not two attempts', async () => {
      const android = await session('a', { build: 'nightly', platform: 'android' });
      await link(android, ref('Login#works'));
      await end(android, 'success');
      await link(await session('i', { build: 'nightly', platform: 'iOS' }), ref('Login#works'));
      const rows = await testCases();
      expect(rows.map((r: any) => [r.variant, r.attempt])).to.deep.equal([
        ['android', 1],
        ['ios', 1],
      ]);
    });

    it('a variant the test names wins over the platform', async () => {
      await link(
        await session('a', { build: 'nightly' }),
        ref('Login#works', { variant: 'android-14-tablet' }),
      );
      const [tc] = await testCases();
      expect(tc.variant).to.equal('android-14-tablet');
    });

    it('the same test again after its first run settled is the next attempt', async () => {
      const first = await session('s1', { build: 'nightly' });
      await link(first, ref('Login#works'));
      await end(first, 'failed');
      const second = await session('s2', { build: 'nightly' });
      await link(second, ref('Login#works'));
      await end(second, 'success');

      const rows = await testCases();
      expect(rows.map((r: any) => [r.attempt, r.status, r.sessions[0].sessionId])).to.deep.equal([
        [1, 'failed', 's1'],
        [2, 'passed', 's2'],
      ]);
    });

    it('windows on one session are separate test cases with their own verdicts', async () => {
      await session('s1', { build: 'nightly' });
      const a = await cases.openWindow(A, 's1', ref('A'), at(1));
      expect(
        await cases.closeWindow(A, 's1', { status: 'passed', message: null }, at(2)),
      ).to.deep.equal({ testCaseId: (a as any).testCaseId, failed: false });
      expect(await cases.failedForEnd(A, 's1')).to.equal(false);
      const b = await cases.openWindow(A, 's1', ref('B'), at(3));
      expect(
        await cases.closeWindow(A, 's1', { status: 'failed', message: 'expected 2, got 3' }, at(4)),
      ).to.deep.equal({ testCaseId: (b as any).testCaseId, failed: true });

      const rows = await testCases();
      expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
        ['A', 'passed'],
        ['B', 'failed'],
      ]);
      expect(rows[0].sessions[0].fromAt.toISOString()).to.equal(at(1).toISOString());
      expect(rows[0].sessions[0].toAt.toISOString()).to.equal(at(2).toISOString());
      expect(rows[0].durationMs).to.equal(60_000);
      expect(rows[1].failureMessage).to.equal('expected 2, got 3');
      expect(await cases.failedForEnd(A, 's1')).to.equal(true);
    });

    it('closing with nothing open answers null', async () => {
      await session('s1', { build: 'nightly' });
      expect(await cases.closeWindow(A, 's1', { status: 'passed', message: null })).to.equal(null);
    });

    it('a window closed by the next one has no verdict', async () => {
      await session('s1', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await cases.openWindow(A, 's1', ref('B'), at(2));
      const rows = await testCases();
      expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
        ['A', 'unknown'],
        ['B', 'running'],
      ]);
      expect(rows[0].sessions[0].status).to.equal('unknown');
    });

    it('the same test opened twice in a row is a second attempt', async () => {
      await session('s1', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await cases.openWindow(A, 's1', ref('A'), at(2));
      const rows = await testCases();
      expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([
        [1, 'unknown'],
        [2, 'running'],
      ]);
    });

    it('a session that ends failed fails the test it had open', async () => {
      const s = await session('s1', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await end(s, 'failed', at(3));
      const [tc] = await testCases();
      expect(tc.status).to.equal('failed');
      expect(tc.sessions[0].status).to.equal('failed');
      expect(tc.sessions[0].toAt.toISOString()).to.equal(at(3).toISOString());
      expect(await cases.failedForEnd(A, 's1')).to.equal(true);
    });

    it('a session that ends well leaves the test it had open with no verdict, never passed', async () => {
      const s = await session('s1', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await end(s, 'success', at(3));
      const [tc] = await testCases();
      expect(tc.status).to.equal('unknown');
      expect(tc.sessions[0].status).to.equal('unknown');
    });

    it('a session with no test cases ends without writing any', async () => {
      const s = await session('s1', { build: 'nightly' });
      await end(s, 'success');
      expect(await db.testCase.count()).to.equal(0);
      expect(await db.testCaseSession.count()).to.equal(0);
    });

    it('the 201st window on a session is refused and writes nothing', async () => {
      await session('s1', { build: 'nightly' });
      const tc = await db.testCase.create({
        data: {
          organizationId: A,
          buildId: buildIdFor(A, 'nightly'),
          testId: 'Many',
          variant: 'android',
          attempt: 1,
          status: 'running',
          source: 'session',
          startedAt: at(0),
        },
      });
      await db.testCaseSession.createMany({
        data: Array.from({ length: 200 }, (_, i) => ({
          organizationId: A,
          testCaseId: tc.id,
          sessionId: 's1',
          fromAt: at(i),
          toAt: i === 199 ? null : at(i),
          status: i === 199 ? null : 'passed',
        })),
      });

      expect(await cases.openWindow(A, 's1', ref('One more'), at(300))).to.deep.equal({
        refused: 'too_many',
      });
      expect(await db.testCase.count()).to.equal(1);
      expect(await db.testCaseSession.count({ where: { status: null } })).to.equal(1);
      expect(await db.testCaseSession.count()).to.equal(200);
    });

    it('a window closed skipped, and only skipped, is skipped', async () => {
      await session('s1', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await cases.closeWindow(A, 's1', { status: 'skipped', message: null }, at(2));
      const [tc] = await testCases();
      expect(tc.status).to.equal('skipped');
    });

    it('a failed window fails its test while another of its sessions still runs', async () => {
      await session('s1', { build: 'nightly' });
      const other = await session('s2', { build: 'nightly' });
      await link(other, ref('Chat', { role: 'receiver' }));
      await cases.openWindow(A, 's1', ref('Chat', { role: 'sender' }), at(1));
      await cases.closeWindow(A, 's1', { status: 'failed', message: null }, at(2));
      const [tc] = await testCases();
      expect(tc.sessions).to.have.length(2);
      expect(tc.status).to.equal('failed');
    });

    it('passed beside skipped, or beside no verdict, is no verdict', async () => {
      for (const second of [{ status: 'skipped' as const, message: null }, null]) {
        const id = second ? 'Mixed-skipped' : 'Mixed-none';
        await session(`${id}-1`, { build: 'nightly' });
        await session(`${id}-2`, { build: 'nightly' });
        await cases.openWindow(A, `${id}-1`, ref(id), at(1));
        await cases.openWindow(A, `${id}-2`, ref(id), at(1));
        await cases.closeWindow(A, `${id}-1`, { status: 'passed', message: null }, at(2));
        await cases.closeWindow(A, `${id}-2`, second, at(2));
        const tc = await db.testCase.findFirst({ where: { testId: id } });
        expect(tc.status, id).to.equal('unknown');
      }
    });

    it('a session that has ended takes no window', async () => {
      const s = await session('s1', { build: 'nightly' });
      await end(s, 'success');
      expect(await cases.openWindow(A, 's1', ref('Late'), at(6))).to.deep.equal({
        refused: 'not_running',
      });
      expect(await db.testCase.count()).to.equal(0);
      expect(await db.testCaseSession.count()).to.equal(0);
    });

    it('a window waiting on the session while it ends is refused once it has ended', async () => {
      await session('s1', { build: 'nightly' });
      let opening: Promise<unknown> | undefined;
      await db.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT id FROM "Session" WHERE id = 's1' FOR UPDATE`);
        opening = cases.openWindow(A, 's1', ref('Late'), at(6));
        // Wait until openWindow is blocked on this transaction's row lock, then end the session.
        for (let tries = 0; ; tries++) {
          const waiting: unknown[] = await db.$queryRawUnsafe(
            `SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`,
          );
          if (waiting.length > 0) break;
          if (tries > 200) throw new Error('openWindow never waited on the session row');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await tx.session.update({
          where: { id: 's1' },
          data: { status: 'success', endTime: at(5) },
        });
        await cases.sessionEnded(tx, A, 's1', 'success', at(5));
      });
      expect(await opening).to.deep.equal({ refused: 'not_running' });
      expect(await db.testCase.count()).to.equal(0);
      expect(await db.testCaseSession.count()).to.equal(0);
    });

    it('a manual session is never linked', async () => {
      await session('m1', { build: 'nightly', manual: true });
      expect(await cases.openWindow(A, 'm1', ref('A'))).to.deep.equal({ refused: 'manual' });
      expect(await db.testCase.count()).to.equal(0);
    });

    it("another organisation's session is unknown", async () => {
      await session('b1', { org: B, build: 'nightly' });
      expect(await cases.openWindow(A, 'b1', ref('A'))).to.deep.equal({
        refused: 'unknown_session',
      });
      expect(await cases.openWindow(A, 'nope', ref('A'))).to.deep.equal({
        refused: 'unknown_session',
      });
      expect(await cases.closeWindow(A, 'b1', null)).to.equal(null);
      expect(await db.testCase.count()).to.equal(0);
    });

    it('a test that never got a device is a not_run attempt with no link', async () => {
      await cases.notRun(B, 'nightly', 'ios', ref('Login#works'));
      let rows = await testCases();
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({
        organizationId: B,
        buildId: buildIdFor(B, 'nightly'),
        testId: 'Login#works',
        variant: 'ios',
        attempt: 1,
        status: 'not_run',
        source: 'session',
      });
      expect(rows[0].sessions).to.have.length(0);
      expect(await db.build.findUnique({ where: { id: buildIdFor(B, 'nightly') } })).to.include({
        name: 'nightly',
        organizationId: B,
      });

      // A later grant for the same test is the next attempt.
      await link(
        await session('b1', { org: B, build: 'nightly', platform: 'ios' }),
        ref('Login#works'),
      );
      rows = await testCases();
      expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([
        [1, 'not_run'],
        [2, 'running'],
      ]);

      // Without a build nothing could ever read it or bound it: nothing is written.
      await cases.notRun(B, null, null, ref('Orphan'));
      expect(await db.testCase.count({ where: { testId: 'Orphan' } })).to.equal(0);
    });

    describe('a not_run meeting held locks', () => {
      /**
       * Runs `sql` from another connection and holds what it locks for `ms`; resolves once held,
       * with the holder's end (wrapped: an async function returning a promise would wait for it).
       */
      async function hold(
        sql: string,
        args: unknown[],
        ms: number,
      ): Promise<{ released: Promise<void> }> {
        let held!: () => void;
        const isHeld = new Promise<void>((resolve) => (held = resolve));
        const holder = db.$transaction(
          async (tx: any) => {
            await tx.$queryRawUnsafe(sql, ...args);
            held();
            await new Promise((resolve) => setTimeout(resolve, ms));
          },
          { maxWait: 5_000, timeout: ms + 10_000 },
        );
        await isHeld;
        return { released: holder };
      }

      it('gives up on a held test key within the lock timeout and writes nothing', async () => {
        await db.build.create({
          data: { id: buildIdFor(A, 'nightly'), name: 'nightly', organizationId: A },
        });
        const { released } = await hold(
          `SELECT pg_advisory_xact_lock(hashtext('xenon.test-case'), hashtext($1))::text`,
          [testCaseKey(A, buildIdFor(A, 'nightly'), 'Login#works', 'android')],
          7_000,
        );
        const started = Date.now();
        const err: any = await cases.notRun(A, 'nightly', 'android', ref('Login#works')).then(
          () => null,
          (e) => e,
        );
        expect(Date.now() - started).to.be.lessThan(4_000);
        expect(err?.meta?.code ?? err?.code).to.equal('55P03');
        expect(await db.testCase.count()).to.equal(0);
        await released;
      });

      it('is written while a report holds the build row', async () => {
        await db.build.create({
          data: { id: buildIdFor(A, 'nightly'), name: 'nightly', organizationId: A },
        });
        const { released } = await hold(
          `SELECT 1 FROM "Build" WHERE id = $1 FOR NO KEY UPDATE`,
          [buildIdFor(A, 'nightly')],
          7_000,
        );
        const started = Date.now();
        await cases.notRun(A, 'nightly', 'android', ref('Login#works'));
        expect(Date.now() - started).to.be.lessThan(4_000);
        expect((await testCases()).map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#works', 'not_run'],
        ]);
        await released;
      });
    });

    it('a not_run never lands on top of a running attempt or one its request overlapped', async () => {
      const s = await session('s1', { build: 'nightly' });
      await link(s, ref('Chat#delivers'));
      // The other phone of the running test: part of that attempt, not a new one.
      await cases.notRun(A, 'nightly', 'android', ref('Chat#delivers'), at(1));
      expect((await testCases()).map((r: any) => [r.attempt, r.status])).to.deep.equal([
        [1, 'running'],
      ]);

      await end(s, 'failed', at(5));
      // Waiting since before that attempt ended: it overlapped it.
      await cases.notRun(A, 'nightly', 'android', ref('Chat#delivers'), at(4));
      // Asked for after it ended: the next attempt.
      await cases.notRun(A, 'nightly', 'android', ref('Chat#delivers'), at(6));
      expect((await testCases()).map((r: any) => [r.attempt, r.status])).to.deep.equal([
        [1, 'failed'],
        [2, 'not_run'],
      ]);
    });

    it('without a build a test case stands alone: another session does not join it', async () => {
      const one = await session('s1');
      const two = await session('s2');
      const x = await link(one, ref('Login#works'));
      const y = await link(two, ref('Login#works'));
      expect(x.testCaseId).to.not.equal(y.testCaseId);
      const rows = await testCases();
      expect(rows.map((r: any) => [r.buildId, r.attempt, r.sessions.length])).to.deep.equal([
        [null, 1, 1],
        [null, 1, 1],
      ]);

      // Its own session's windows still count attempts.
      await cases.openWindow(A, 's1', ref('Window'), at(1));
      await cases.openWindow(A, 's1', ref('Window'), at(2));
      const windows = await db.testCase.findMany({
        where: { testId: 'Window' },
        orderBy: { attempt: 'asc' },
      });
      expect(windows.map((r: any) => r.attempt)).to.deep.equal([1, 2]);
    });

    it('a test case set by a report is never changed by a session', async () => {
      const s = await session('s1', { build: 'nightly' });
      const { testCaseId } = await link(s, ref('Login#works'));
      await db.testCase.update({
        where: { id: testCaseId },
        data: { source: 'report', status: 'passed' },
      });
      await end(s, 'failed');
      const [tc] = await testCases();
      expect(tc).to.include({ source: 'report', status: 'passed', endedAt: null });
    });

    it('two sessions of one test ending at the same moment leave it settled, not running', async () => {
      for (let round = 0; round < 5; round++) {
        const sender = await session(`send-${round}`, { build: 'nightly' });
        const receiver = await session(`recv-${round}`, { build: 'nightly' });
        const { testCaseId } = await link(sender, ref(`Chat#${round}`, { role: 'sender' }));
        await link(receiver, ref(`Chat#${round}`, { role: 'receiver' }));
        await Promise.all([end(sender, 'success'), end(receiver, 'success')]);
        const tc = await db.testCase.findUnique({ where: { id: testCaseId } });
        expect(tc.status, `round ${round}`).to.equal('passed');
      }
    });

    it('two sessions swapping tests at the same moment both succeed', async () => {
      const s1 = await session('s1', { build: 'nightly' });
      const s2 = await session('s2', { build: 'nightly' });
      await cases.openWindow(A, 's1', ref('A'), at(1));
      await cases.openWindow(A, 's2', ref('B'), at(1));
      for (let round = 0; round < 10; round++) {
        const [first, second] = round % 2 === 0 ? ['B', 'A'] : ['A', 'B'];
        const answers = await Promise.all([
          cases.openWindow(A, 's1', ref(first), at(2 + round)),
          cases.openWindow(A, 's2', ref(second), at(2 + round)),
        ]);
        for (const answer of answers) expect(answer).to.have.property('testCaseId');
      }
      await end(s1, 'success', at(20));
      await end(s2, 'success', at(20));
      const rows = await testCases();
      expect(rows.length).to.be.greaterThan(0);
      for (const tc of rows) expect(tc.status, `${tc.testId} #${tc.attempt}`).to.equal('unknown');
      // Every window was closed, exactly once.
      expect(await db.testCaseSession.count({ where: { status: null } })).to.equal(0);
      expect(await db.testCaseSession.count()).to.equal(22);
    });

    describe('a link naming no variant', () => {
      it("joins a running attempt of the test on another platform, taking that attempt's variant", async () => {
        const sender = await session('android-1', { build: 'nightly', platform: 'android' });
        const receiver = await session('ios-1', { build: 'nightly', platform: 'iOS' });
        const x = await link(sender, ref('Chat#delivers', { role: 'sender' }));
        const y = await link(receiver, ref('Chat#delivers', { role: 'receiver' }));
        expect(y.testCaseId).to.equal(x.testCaseId);
        const rows = await testCases();
        expect(rows.map((r: any) => [r.variant, r.attempt, r.sessions.length])).to.deep.equal([
          ['android', 1, 2],
        ]);
      });

      it('joins it from a window too', async () => {
        await link(await session('android-1', { build: 'nightly' }), ref('Chat#delivers'));
        await session('ios-1', { build: 'nightly', platform: 'iOS' });
        const opened = await cases.openWindow(A, 'ios-1', ref('Chat#delivers'), at(1));
        const rows = await testCases();
        expect(rows.map((r: any) => [r.variant, r.sessions.length])).to.deep.equal([
          ['android', 2],
        ]);
        expect((opened as any).testCaseId).to.equal(rows[0].id);
      });

      it("prefers its own platform's running attempt over another's", async () => {
        const android = await session('android-1', { build: 'nightly' });
        await link(android, ref('Chat#delivers', { variant: 'ios' }));
        await link(await session('android-2', { build: 'nightly' }), ref('Chat#delivers'));
        await link(
          await session('android-3', { build: 'nightly' }),
          ref('Chat#delivers', { variant: null }),
        );
        const rows = (await testCases()).filter((r: any) => r.testId === 'Chat#delivers');
        // android-2 joined the iOS-named attempt (the only one running); android-3 joined it too.
        expect(rows.map((r: any) => [r.variant, r.sessions.length])).to.deep.equal([['ios', 3]]);

        const ios = await session('ios-9', { build: 'mixed', platform: 'iOS' });
        await link(await session('android-9', { build: 'mixed' }), ref('Both'));
        await link(ios, ref('Both', { variant: 'ios' }));
        await link(await session('ios-10', { build: 'mixed', platform: 'iOS' }), ref('Both'));
        const both = (await testCases()).filter((r: any) => r.testId === 'Both');
        expect(both.map((r: any) => [r.variant, r.sessions.length])).to.deep.equal([
          ['android', 1],
          ['ios', 2],
        ]);
      });

      it('a link naming its variant never joins another variant', async () => {
        await link(await session('android-1', { build: 'nightly' }), ref('Login#works'));
        await link(
          await session('ios-1', { build: 'nightly', platform: 'iOS' }),
          ref('Login#works', { variant: 'ios' }),
        );
        expect((await testCases()).map((r: any) => r.variant)).to.deep.equal(['android', 'ios']);
      });
    });

    describe('a not_run on another platform', () => {
      it('never lands beside a running attempt of the test it would have joined', async () => {
        const android = await session('android-1', { build: 'nightly' });
        await link(android, ref('Chat#delivers'));
        // The iPhone of the running test never got a device: part of that attempt.
        await cases.notRun(A, 'nightly', 'ios', ref('Chat#delivers'), at(1));
        expect((await testCases()).map((r: any) => [r.variant, r.attempt, r.status])).to.deep.equal(
          [['android', 1, 'running']],
        );
        // Naming its variant, it is its own result.
        await cases.notRun(A, 'nightly', 'ios', ref('Chat#delivers', { variant: 'ios' }), at(1));
        await end(android, 'success', at(5));
        // Once that attempt ended, nothing to join: its own platform's next attempt.
        await cases.notRun(A, 'nightly', 'ios', ref('Chat#delivers'));
        expect((await testCases()).map((r: any) => [r.variant, r.attempt, r.status])).to.deep.equal(
          [
            ['android', 1, 'passed'],
            ['ios', 1, 'not_run'],
            ['ios', 2, 'not_run'],
          ],
        );
      });
    });

    describe('a not_run with no platform known', () => {
      it('takes the only variant the test already has in the build, else none', async () => {
        const s = await session('ios-1', { build: 'nightly', platform: 'iOS' });
        await link(s, ref('Login#works'));
        await end(s, 'failed');
        await cases.notRun(A, 'nightly', null, ref('Login#works'));
        expect((await testCases()).map((r: any) => [r.variant, r.attempt, r.status])).to.deep.equal(
          [
            ['ios', 1, 'failed'],
            ['ios', 2, 'not_run'],
          ],
        );

        const a = await session('android-1', { build: 'nightly' });
        await link(a, ref('Login#works'));
        await end(a, 'success');
        await cases.notRun(A, 'nightly', null, ref('Login#works'));
        await cases.notRun(A, 'nightly', null, ref('Fresh#test'));
        expect(
          (await testCases()).map((r: any) => [r.testId, r.variant, r.attempt, r.status]),
        ).to.deep.equal([
          ['Fresh#test', '', 1, 'not_run'],
          ['Login#works', '', 1, 'not_run'],
          ['Login#works', 'android', 1, 'passed'],
          ['Login#works', 'ios', 1, 'failed'],
          ['Login#works', 'ios', 2, 'not_run'],
        ]);
      });
    });

    describe('a test that failed and then passed in one session', () => {
      const pass = { status: 'passed' as const, message: null };
      const fail = { status: 'failed' as const, message: 'broke' };

      it('does not fail the session when its retry passed', async () => {
        await session('s1', { build: 'nightly' });
        await cases.openWindow(A, 's1', ref('A'), at(1));
        await cases.closeWindow(A, 's1', fail, at(2));
        await cases.openWindow(A, 's1', ref('A'), at(3));
        await cases.closeWindow(A, 's1', pass, at(4));
        expect(await cases.failedForEnd(A, 's1')).to.equal(false);
        // Each attempt keeps its own verdict.
        expect((await testCases()).map((r: any) => [r.attempt, r.status])).to.deep.equal([
          [1, 'failed'],
          [2, 'passed'],
        ]);
      });

      it('fails it when one test failed and another passed', async () => {
        await session('s1', { build: 'nightly' });
        await cases.openWindow(A, 's1', ref('A'), at(1));
        await cases.closeWindow(A, 's1', fail, at(2));
        await cases.openWindow(A, 's1', ref('B'), at(3));
        await cases.closeWindow(A, 's1', pass, at(4));
        expect(await cases.failedForEnd(A, 's1')).to.equal(true);
      });

      it('fails it when the test passed and then failed', async () => {
        await session('s1', { build: 'nightly' });
        await cases.openWindow(A, 's1', ref('A'), at(1));
        await cases.closeWindow(A, 's1', pass, at(2));
        await cases.openWindow(A, 's1', ref('A'), at(3));
        await cases.closeWindow(A, 's1', fail, at(4));
        expect(await cases.failedForEnd(A, 's1')).to.equal(true);
      });

      it('a retry closed with no verdict leaves the failure standing', async () => {
        await session('s1', { build: 'nightly' });
        await cases.openWindow(A, 's1', ref('A'), at(1));
        await cases.closeWindow(A, 's1', fail, at(2));
        await cases.openWindow(A, 's1', ref('A'), at(3));
        await cases.openWindow(A, 's1', ref('B'), at(4));
        expect(await cases.failedForEnd(A, 's1')).to.equal(true);
      });
    });

    describe("a build's bound of test cases", () => {
      let small: TestCaseService;
      let lines: string[];
      beforeEach(() => {
        small = new TestCaseService({ db, maxTestCasesPerBuild: 2 });
        lines = [];
        // The logger writes each line to the console method of its level.
        for (const level of ['info', 'warn'] as const) {
          sinon.stub(console, level).callsFake((line: unknown) => void lines.push(String(line)));
        }
      });
      afterEach(() => sinon.restore());

      it('skips a link past it with a log line, and still joins a running attempt', async () => {
        await linkMaybe(await session('s1', { build: 'nightly' }), ref('A'), small);
        await linkMaybe(await session('s2', { build: 'nightly' }), ref('B'), small);
        const skipped = await linkMaybe(await session('s3', { build: 'nightly' }), ref('C'), small);
        expect(skipped).to.equal(null);
        expect(lines.some((l) => l.includes('s3') && l.includes('2 test cases'))).to.equal(true);
        const joined = await linkMaybe(await session('s4', { build: 'nightly' }), ref('A'), small);
        expect(joined).to.have.property('testCaseId');
        expect((await testCases()).map((r: any) => [r.testId, r.sessions.length])).to.deep.equal([
          ['A', 2],
          ['B', 1],
        ]);
      });

      it('refuses a window past it, leaving the open window open', async () => {
        await session('s1', { build: 'nightly' });
        await small.openWindow(A, 's1', ref('A'), at(1));
        await small.openWindow(A, 's1', ref('B'), at(2));
        expect(await small.openWindow(A, 's1', ref('C'), at(3))).to.deep.equal({
          refused: 'too_many',
        });
        const rows = await testCases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['A', 'unknown'],
          ['B', 'running'],
        ]);
        expect(await db.testCaseSession.count({ where: { status: null } })).to.equal(1);
      });

      it('skips a not_run past it with a log line', async () => {
        await small.notRun(A, 'nightly', 'android', ref('A'));
        await small.notRun(A, 'nightly', 'android', ref('B'));
        await small.notRun(A, 'nightly', 'android', ref('C'));
        expect((await testCases()).map((r: any) => r.testId)).to.deep.equal(['A', 'B']);
        expect(lines.some((l) => l.includes('not run') && l.includes('2 test cases'))).to.equal(
          true,
        );
      });
    });
  },
);
