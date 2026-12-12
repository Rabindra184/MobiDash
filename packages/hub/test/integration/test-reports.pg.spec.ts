/**
 * Test reports and build information over REST
 * (docs/superpowers/specs/2026-12-06-test-case-results-design.md, "The report" and "Build
 * information"): an uploaded JUnit or JSON report sets the verdicts of the attempts it names and
 * adds the tests no session ran. Through the build router with a real Principal, against a real
 * Postgres; skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { DeviceState } from '@xenon-device-management/core';
import { AuditService } from '../../src/audit/AuditService';
import { bindAuditPrincipal, openAuditContext } from '../../src/audit/context';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { makeV1BuildRouter, parsesOwnBody } from '../../src/routers/v1-build.router';
import { RunHistory } from '../../src/session/RunHistory';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TestCaseService, buildIdFor } from '../../src/testcases/TestCaseService';
import { parseJUnit } from '../../src/testcases/junit';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ORG_B = 'org_reports_b';
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const principal = (orgId: string, role: Principal['role']): Principal => ({
  orgId,
  actor: { type: 'user', id: `${role}-${orgId}` },
  role,
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
});
const ENGINEER = principal(ORG, 'engineer');
const VIEWER = principal(ORG, 'viewer');
const ENGINEER_B = principal(ORG_B, 'engineer');
const XML = 'application/xml';
const JSON_TYPE = 'application/json';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const suite = (cases: string) => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites><testsuite name="Login">${cases}</testsuite></testsuites>`;
const passed = (name: string) => `<testcase classname="Login" name="${name}" time="1.5"/>`;
const failed = (name: string, why = 'expected true') =>
  `<testcase classname="Login" name="${name}" time="2"><failure message="${why}"/></testcase>`;
const timed = (startedAt: Date) =>
  JSON.stringify({
    tests: [{ testCase: 'Login#accepts', status: 'passed', startedAt, durationMs: 1000 }],
  });
const skipped = (name: string) =>
  `<testcase classname="Login" name="${name}"><skipped/></testcase>`;

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Test reports and build information (real Postgres)',
  function () {
    this.timeout(180_000);

    let testDb: TestDb;
    let db: any;
    let audit: AuditService;
    let testCases: TestCaseService;
    let sessions: LeasedSessionService;
    let server: http.Server;
    let base: string;
    let as: Principal = ENGINEER;
    let parsed = 0;
    let options: Record<string, unknown> = {};
    let devices = 0;

    /** The router, rebuilt per test so its rate limit and gate start fresh. */
    function mount() {
      const app = express();
      const json = express.json();
      app.use((req, res, next) => (parsesOwnBody(req.path) ? next() : json(req, res, next)));
      app.use(openAuditContext(audit));
      app.use((req, _res, next) => {
        req.principal = as;
        next();
      });
      app.use(bindAuditPrincipal);
      app.use(
        '/xenon/api/v1/builds',
        makeV1BuildRouter(new RunHistory(db), undefined, {
          testCases,
          parse: (xml: string) => {
            parsed++;
            return parseJUnit(xml);
          },
          ...options,
        }),
      );
      return app;
    }

    async function listen(app: express.Express) {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }

    async function restart() {
      await stop();
      await listen(mount());
    }

    const upload = (
      body: string | Buffer,
      q: { name?: string; variant?: string; type?: string } = {},
    ) => {
      const params = new URLSearchParams();
      if (q.name !== undefined || !('name' in q)) params.set('name', q.name ?? 'nightly');
      if (q.variant !== undefined) params.set('variant', q.variant);
      return request(base)
        .post(`/xenon/api/v1/builds/test-results?${params}`)
        .set('Content-Type', q.type ?? XML)
        .send(body as any);
    };
    const putInfo = (body: unknown, name = 'nightly') =>
      request(base)
        .put(`/xenon/api/v1/builds/info?name=${encodeURIComponent(name)}`)
        .send(body as any);

    const cases = (orgId = ORG) =>
      db.testCase.findMany({
        where: { organizationId: orgId },
        orderBy: [{ testId: 'asc' }, { variant: 'asc' }, { attempt: 'asc' }],
        include: { sessions: true },
      });
    const summary = async (orgId = ORG) =>
      (await cases(orgId)).map((c: any) => [c.testId, c.variant, c.attempt, c.status, c.source]);
    const reports = () => db.testReport.count();

    async function device(platform = 'android') {
      const udid = `${platform}-${++devices}`;
      await db.device.create({
        data: {
          udid,
          host: 'mac-1',
          nodeId: 'node-1',
          name: udid,
          platform,
          sdk: '17',
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
        },
      });
    }

    /** A session that runs one test; ended with `result` unless left running. */
    async function runTest(
      testCase: string,
      opts: {
        build?: string;
        platform?: 'android' | 'ios';
        result?: 'success' | 'failed' | 'running';
      } = {},
    ): Promise<string> {
      const platform = opts.platform ?? 'android';
      await device(platform);
      const created = await sessions.create(ME, {
        platformName: platform === 'ios' ? 'iOS' : 'Android',
        'xenon:build': opts.build ?? 'nightly',
        'xenon:testCase': testCase,
      });
      expect(created.status, JSON.stringify(created)).to.equal('ALLOCATED');
      const result = opts.result ?? 'success';
      if (result === 'failed') {
        await sessions.end(created.sessionId, ORG, 'assertion failed', 'failed');
      } else if (result === 'success') {
        await sessions.end(created.sessionId, ORG);
      }
      return created.sessionId!;
    }

    before(async () => {
      testDb = createTestDb('test_reports_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_B, name: 'B', slug: 'reports-b' } });
      audit = new AuditService(db);
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.testCaseSession.deleteMany();
      await db.testCase.deleteMany();
      await db.testReport.deleteMany();
      await db.sessionCommand.deleteMany();
      await db.session.deleteMany();
      await db.build.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      as = ENGINEER;
      parsed = 0;
      options = {};
      testCases = new TestCaseService({ db, audit });
      const history = new SessionHistory(db, { testCases });
      sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        history,
        testCases,
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
      await listen(mount());
    });

    afterEach(async () => {
      if (server) await stop();
    });

    describe('matching reported tests to attempts', () => {
      it('sets the verdicts of the session-made test cases it names and counts them matched', async () => {
        await runTest('Login#accepts');
        await runTest('Login#rejects');
        const res = await upload(suite(passed('accepts') + failed('rejects'))).expect(200);
        expect(res.body).to.deep.equal({ stored: 2, matched: 2, created: 0, repeated: false });
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'passed', 'report'],
          ['Login#rejects', 'android', 1, 'failed', 'report'],
        ]);
        const rejects = (await cases()).find((c: any) => c.testId === 'Login#rejects');
        expect(rejects.failureMessage).to.equal('expected true');
        expect(rejects.durationMs).to.equal(2000);
        expect(rejects.sessions).to.have.length(1);
      });

      it('turns a session-derived pass into the failure the report gives, leaving the Session row alone', async () => {
        const sessionId = await runTest('Login#accepts');
        const before = await db.session.findUnique({ where: { id: sessionId } });
        expect((await cases())[0].status).to.equal('passed');

        await upload(suite(failed('accepts'))).expect(200);
        expect((await cases())[0]).to.include({ status: 'failed', source: 'report' });
        const after = await db.session.findUnique({ where: { id: sessionId } });
        expect(after).to.deep.equal(before);
      });

      it('lands a report naming a retried test once on its last attempt; the earlier failure stays', async () => {
        await runTest('Login#accepts', { result: 'failed' });
        await runTest('Login#accepts');
        const res = await upload(suite(passed('accepts'))).expect(200);
        expect(res.body).to.include({ matched: 1, created: 0 });
        const rows = await cases();
        expect(
          rows.map((c: any) => [c.attempt, c.status, c.source, c.reportId !== null]),
        ).to.deep.equal([
          [1, 'failed', 'session', false],
          [2, 'passed', 'report', true],
        ]);
      });

      it('gives a rerun failure the earlier attempt and the final pass the last one', async () => {
        await runTest('Login#accepts', { result: 'failed' });
        await runTest('Login#accepts');
        const xml = suite(
          '<testcase classname="Login" name="accepts" time="3">' +
            '<flakyFailure message="first try" time="1"/></testcase>',
        );
        const res = await upload(xml).expect(200);
        expect(res.body).to.include({ stored: 2, matched: 2, created: 0 });
        const rows = await cases();
        expect(rows.map((c: any) => [c.attempt, c.status, c.failureMessage])).to.deep.equal([
          [1, 'failed', 'first try'],
          [2, 'passed', null],
        ]);
      });

      it('creates a test only the report names, with no session and no variant', async () => {
        const res = await upload(suite(skipped('later'))).expect(200);
        expect(res.body).to.deep.equal({ stored: 1, matched: 0, created: 1, repeated: false });
        const [row] = await cases();
        expect(row).to.include({
          testId: 'Login#later',
          suite: 'Login',
          variant: '',
          attempt: 1,
          status: 'skipped',
          source: 'report',
        });
        expect(row.sessions).to.deep.equal([]);
      });

      it('creates the build when no session of it exists yet', async () => {
        await upload(suite(passed('accepts')), { name: 'fresh-build' }).expect(200);
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'fresh-build') } });
        expect(build).to.include({ name: 'fresh-build', organizationId: ORG });
      });

      it('sets the end of a still-running attempt it gives a verdict to', async () => {
        const sessionId = await runTest('Login#accepts', { result: 'running' });
        await upload(suite(passed('accepts'))).expect(200);
        let [row] = await cases();
        expect(row.status).to.equal('passed');
        expect(row.endedAt).to.be.instanceOf(Date);
        // The session's later end does not change the report's verdict.
        await sessions.end(sessionId, ORG, 'assertion failed', 'failed');
        [row] = await cases();
        expect(row).to.include({ status: 'passed', source: 'report' });
      });

      it('two different reports add up', async () => {
        await upload(suite(passed('one'))).expect(200);
        await upload(suite(failed('two'))).expect(200);
        expect(await summary()).to.deep.equal([
          ['Login#one', '', 1, 'passed', 'report'],
          ['Login#two', '', 1, 'failed', 'report'],
        ]);
        expect(await reports()).to.equal(2);
      });

      it('a second report naming a test again adds an attempt, never rewrites the first', async () => {
        await upload(suite(failed('one'))).expect(200);
        const res = await upload(suite(passed('one') + '<!-- run 2 -->')).expect(200);
        expect(res.body).to.include({ matched: 0, created: 1 });
        expect(await summary()).to.deep.equal([
          ['Login#one', '', 1, 'failed', 'report'],
          ['Login#one', '', 2, 'passed', 'report'],
        ]);
      });

      it('matches by start time within the window when the report gives one', async () => {
        await runTest('Login#accepts', { result: 'failed' });
        await runTest('Login#accepts');
        const [first] = await cases();
        // Just before attempt 1, so nearer to it than to attempt 2, though attempt 2 is newest.
        await upload(timed(new Date(first.startedAt.getTime() - 500)), { type: JSON_TYPE }).expect(
          200,
        );
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'passed', 'report'],
          ['Login#accepts', 'android', 2, 'passed', 'session'],
        ]);
      });

      it('a timed test far outside every window joins the newest free attempt, not a new one', async () => {
        await runTest('Login#accepts', { result: 'failed' });
        await runTest('Login#accepts');
        const [first] = await cases();
        const res = await upload(timed(new Date(first.startedAt.getTime() - 3_600_000)), {
          type: JSON_TYPE,
        }).expect(200);
        expect(res.body).to.include({ matched: 1, created: 0 });
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'session'],
          ['Login#accepts', 'android', 2, 'passed', 'report'],
        ]);
      });

      it('a timed test with no free attempt left is a new attempt', async () => {
        await runTest('Login#accepts');
        await upload(suite(failed('accepts'))).expect(200);
        const res = await upload(timed(new Date(Date.now() - 3_600_000)), {
          type: JSON_TYPE,
        }).expect(200);
        expect(res.body).to.include({ matched: 0, created: 1 });
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'report'],
          ['Login#accepts', 'android', 2, 'passed', 'report'],
        ]);
      });

      it("a wdio test minutes into its suite, timed by the suite's start, joins its session's attempt", async () => {
        await runTest('Login#accepts');
        // wdio writes the suite's start only; its tests inherit it. This one ran 5 minutes in.
        const suiteStart = new Date(Date.now() - 5 * 60_000).toISOString();
        const xml = `<testsuites><testsuite name="Login" timestamp="${suiteStart}" time="320">
          <testcase classname="Login" name="accepts" time="2"><failure message="no"/></testcase>
          </testsuite></testsuites>`;
        const res = await upload(xml).expect(200);
        expect(res.body).to.include({ matched: 1, created: 0 });
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'report'],
        ]);
      });

      it("a retried test's final pass timed only by its suite never overwrites the first try's failure", async () => {
        await device();
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
        });
        const id = created.sessionId!;
        const suiteStart = new Date();
        await testCases.openWindow(ORG, id, {
          testCase: 'Login#accepts',
          suite: null,
          role: null,
          variant: null,
        });
        await testCases.closeWindow(ORG, id, { status: 'failed', message: 'first try broke' });
        await testCases.openWindow(ORG, id, {
          testCase: 'Login#accepts',
          suite: null,
          role: null,
          variant: null,
        });
        await testCases.closeWindow(ORG, id, { status: 'passed', message: null });
        await sessions.end(id, ORG);
        // One passed entry, carrying only the suite's timestamp, within a minute of both tries.
        const xml = `<testsuites><testsuite name="Login" timestamp="${suiteStart.toISOString()}">
          <testcase classname="Login" name="accepts" time="1"/></testsuite></testsuites>`;
        const res = await upload(xml).expect(200);
        expect(res.body).to.include({ stored: 1, matched: 1, created: 0 });
        const rows = await cases();
        expect(
          rows.map((c: any) => [c.attempt, c.status, c.source, c.failureMessage]),
        ).to.deep.equal([
          [1, 'failed', 'session', 'first try broke'],
          [2, 'passed', 'report', null],
        ]);
        const listed = await new RunHistory(db).build(ORG, 'nightly', null);
        expect(listed!.tests).to.include({ total: 1, passed: 1, flaky: 1 });
      });

      it("dates a test the report creates by its suite's timestamp when it has none of its own", async () => {
        const suiteStart = '2026-12-06T08:00:00.000Z';
        await upload(
          `<testsuites><testsuite name="Login" timestamp="${suiteStart}"><testcase classname="Login" name="later"><skipped/></testcase></testsuite></testsuites>`,
        ).expect(200);
        const [row] = await cases();
        expect(row.startedAt.toISOString()).to.equal(suiteStart);
      });

      it('keeps failure text only for failed results', async () => {
        await upload(
          JSON.stringify({
            tests: [
              { testCase: 'T#skipped', status: 'skipped', message: 'not on this device' },
              { testCase: 'T#passed', status: 'passed', message: 'all good' },
              { testCase: 'T#failed', status: 'failed', message: 'broke' },
            ],
          }),
          { type: JSON_TYPE },
        ).expect(200);
        expect((await cases()).map((c: any) => [c.testId, c.failureMessage])).to.deep.equal([
          ['T#failed', 'broke'],
          ['T#passed', null],
          ['T#skipped', null],
        ]);
      });

      it('ignores an attempt a JSON test names', async () => {
        await runTest('Login#accepts', { result: 'failed' });
        await runTest('Login#accepts');
        await upload(
          JSON.stringify({ tests: [{ testCase: 'Login#accepts', status: 'skipped', attempt: 1 }] }),
          { type: JSON_TYPE },
        ).expect(200);
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'session'],
          ['Login#accepts', 'android', 2, 'skipped', 'report'],
        ]);
      });
    });

    describe('variants', () => {
      it('?variant=ios touches only the iOS results of a build with both', async () => {
        await runTest('Login#accepts', { platform: 'android' });
        await runTest('Login#accepts', { platform: 'ios' });
        await upload(suite(failed('accepts')), { variant: 'ios' }).expect(200);
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'passed', 'session'],
          ['Login#accepts', 'ios', 1, 'failed', 'report'],
        ]);
      });

      it('stores every unambiguous test and names the ambiguous ones, 200', async () => {
        await runTest('Login#accepts', { platform: 'android' });
        await runTest('Login#accepts', { platform: 'ios' });
        const before = await summary();
        const res = await upload(suite(passed('other') + failed('accepts'))).expect(200);
        expect(res.body).to.deep.equal({
          stored: 1,
          matched: 0,
          created: 1,
          repeated: false,
          ambiguous: ['Login#accepts'],
          ambiguousCount: 1,
        });
        // The ambiguous test's attempts are untouched; the other test is stored.
        expect(await summary()).to.deep.equal([
          ...before,
          ['Login#other', '', 1, 'passed', 'report'],
        ]);
        expect(await reports()).to.equal(1);

        // The same file again answers the same, ambiguous ids included, and stores nothing more.
        const again = await upload(suite(passed('other') + failed('accepts'))).expect(200);
        expect(again.body).to.deep.equal({ ...res.body, repeated: true });
        expect(await reports()).to.equal(1);

        // Sent per platform, it lands.
        await upload(suite(failed('accepts')), { variant: 'ios' }).expect(200);
        expect((await summary()).filter((r: any) => r[0] === 'Login#accepts')).to.deep.equal([
          ['Login#accepts', 'android', 1, 'passed', 'session'],
          ['Login#accepts', 'ios', 1, 'failed', 'report'],
        ]);
      });

      it('names at most 50 ambiguous tests, once each', async () => {
        await db.build.upsert({
          where: { id: buildIdFor(ORG, 'nightly') },
          create: { id: buildIdFor(ORG, 'nightly'), name: 'nightly', organizationId: ORG },
          update: {},
        });
        for (let i = 0; i < 52; i++) {
          for (const platform of ['android', 'ios'] as const) {
            await db.testCase.create({
              data: {
                organizationId: ORG,
                buildId: buildIdFor(ORG, 'nightly'),
                testId: `Login#t${i}`,
                variant: platform,
                attempt: 1,
                status: 'passed',
                source: 'session',
                startedAt: new Date(),
              },
            });
          }
        }
        const tests = Array.from({ length: 52 }, (_, i) => passed(`t${i}`)).join('');
        const res = await upload(suite(tests + passed('t0'))).expect(200);
        expect(res.body.stored).to.equal(0);
        expect(res.body.ambiguous).to.have.length(50);
        expect(new Set(res.body.ambiguous).size).to.equal(50);
        expect(res.body.ambiguousCount).to.equal(52);
        // A repeat answers the true count too, not the cut list's length.
        const again = await upload(suite(tests + passed('t0'))).expect(200);
        expect(again.body).to.deep.equal({ ...res.body, repeated: true });
      });

      it('a test joins the only variant its test id has in the build', async () => {
        await runTest('Login#accepts', { platform: 'ios' });
        await upload(suite(failed('accepts'))).expect(200);
        expect(await summary()).to.deep.equal([['Login#accepts', 'ios', 1, 'failed', 'report']]);
      });

      it("a JSON test's own variant wins over the upload's", async () => {
        await runTest('Login#accepts', { platform: 'android' });
        await runTest('Login#accepts', { platform: 'ios' });
        await upload(
          JSON.stringify({
            variant: 'android',
            tests: [{ testCase: 'Login#accepts', status: 'failed', variant: 'ios' }],
          }),
          { type: JSON_TYPE },
        ).expect(200);
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'passed', 'session'],
          ['Login#accepts', 'ios', 1, 'failed', 'report'],
        ]);
      });
    });

    describe('the same report again', () => {
      it('answers repeated with the first counts, stores nothing more and never parses it', async () => {
        await runTest('Login#accepts');
        const xml = suite(passed('accepts') + skipped('later'));
        const first = await upload(xml).expect(200);
        expect(parsed).to.equal(1);
        const rows = await summary();
        const again = await upload(xml).expect(200);
        expect(again.body).to.deep.equal({ ...first.body, repeated: true });
        expect(parsed).to.equal(1);
        expect(await summary()).to.deep.equal(rows);
        expect(await reports()).to.equal(1);
      });

      it('the same bytes sent for two variants are two reports', async () => {
        await runTest('Login#accepts', { platform: 'android' });
        await runTest('Login#accepts', { platform: 'ios' });
        const xml = suite(failed('accepts'));
        const android = await upload(xml, { variant: 'android' }).expect(200);
        const ios = await upload(xml, { variant: 'ios' }).expect(200);
        expect([android.body.repeated, ios.body.repeated]).to.deep.equal([false, false]);
        expect((await upload(xml, { variant: 'ios' }).expect(200)).body.repeated).to.equal(true);
        expect(await summary()).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'report'],
          ['Login#accepts', 'ios', 1, 'failed', 'report'],
        ]);
        expect(await reports()).to.equal(2);
      });

      it('an empty ?variant= is the same report as none', async () => {
        await runTest('Login#accepts');
        const xml = suite(failed('accepts'));
        const first = await upload(xml, { variant: '' }).expect(200);
        expect(first.body.repeated).to.equal(false);
        const rows = await summary();
        expect(rows).to.deep.equal([['Login#accepts', 'android', 1, 'failed', 'report']]);
        const absent = await upload(xml).expect(200);
        expect(absent.body).to.deep.equal({ ...first.body, repeated: true });
        expect(parsed).to.equal(1);
        expect(await summary()).to.deep.equal(rows);
        expect(await reports()).to.equal(1);
        const stored = await db.testReport.findFirst({ select: { variant: true } });
        // Stored as no upload variant (the column's '').
        expect(stored.variant).to.equal('');
      });

      it('two uploads of the same bytes at once store it once, from no build at all', async () => {
        const xml = suite(passed('a') + passed('b') + failed('c'));
        const [one, two] = await Promise.all([
          upload(xml, { name: 'racing' }),
          upload(xml, { name: 'racing' }),
        ]);
        expect([one.status, two.status]).to.deep.equal([200, 200]);
        expect([one.body.repeated, two.body.repeated].sort()).to.deep.equal([false, true]);
        expect(await reports()).to.equal(1);
        expect((await cases()).length).to.equal(3);
      });
    });

    describe('concurrency with sessions', () => {
      it('a report racing a session end neither loses nor duplicates the test case', async () => {
        for (let i = 0; i < 5; i++) {
          await db.testCaseSession.deleteMany();
          await db.testCase.deleteMany();
          await db.testReport.deleteMany();
          const build = `race-${i}`;
          const sessionId = await runTest('Login#accepts', { build, result: 'running' });
          const xml = suite(failed('accepts') + `<!-- ${i} -->`);
          const [, res] = await Promise.all([
            sessions.end(sessionId, ORG),
            upload(xml, { name: build }),
          ]);
          expect(res.status).to.equal(200);
          const rows = await summary();
          expect(rows).to.deep.equal([['Login#accepts', 'android', 1, 'failed', 'report']]);
        }
      });

      it('never deadlocks against a session adding an attempt under the same test key', async () => {
        // A session's new attempt holds the test key, then inserts a row whose build foreign key
        // takes a share lock on the Build row: the report holding the Build row must not block it.
        await upload(suite(passed('seed')), { name: 'locks', variant: 'android' }).expect(200);
        const buildId = buildIdFor(ORG, 'locks');
        const key = [ORG, buildId, 'Login#accepts', 'android'].join('\u001f');
        let locked!: () => void;
        const isLocked = new Promise<void>((resolve) => (locked = resolve));
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const holder = db.$transaction(
          async (tx: any) => {
            await tx.$queryRawUnsafe(
              `SELECT pg_advisory_xact_lock(hashtext('xenon.test-case'), hashtext($1))::text`,
              key,
            );
            locked();
            await released;
            await tx.testCase.create({
              data: {
                id: `held-${Date.now()}`,
                organizationId: ORG,
                buildId,
                testId: 'Login#accepts',
                variant: 'android',
                attempt: 1,
                status: 'running',
                source: 'session',
                startedAt: new Date(),
              },
            });
          },
          { timeout: 30_000 },
        );
        await isLocked;
        const uploaded = upload(suite(failed('accepts')), { name: 'locks', variant: 'android' });
        const pending = uploaded.then((r) => r);
        await sleep(500);
        release();
        await holder;
        const res = await pending;
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body).to.include({ matched: 1, created: 0 });
      });
    });

    describe('bounds and refusals', () => {
      it('refuses 5001 JSON tests with 413 and takes 5000', async () => {
        const tests = (n: number) =>
          JSON.stringify({
            tests: Array.from({ length: n }, (_, i) => ({ testCase: `T#${i}`, status: 'passed' })),
          });
        const over = await upload(tests(5001), { type: JSON_TYPE }).expect(413);
        expect(over.body.error).to.equal('too_many');
        expect(await reports()).to.equal(0);
        const res = await upload(tests(5000), { type: JSON_TYPE }).expect(200);
        expect(res.body).to.include({ stored: 5000, created: 5000 });
      });

      it('refuses a JUnit report of more than 5000 tests with 413', async () => {
        const xml = `<testsuite name="s">${'<testcase name="t"/>'.repeat(5001)}</testsuite>`;
        expect((await upload(xml).expect(413)).body.error).to.equal('too_many');
      });

      it('refuses a report that would take a build past 20000 test cases, storing nothing', async () => {
        await upload(suite(passed('seed')), { name: 'huge' }).expect(200);
        await db.$executeRawUnsafe(
          `INSERT INTO test_cases (id, organization_id, build_id, test_id, variant, attempt, status,
                                   source, started_at)
           SELECT 'bulk-' || g, $1, $2, 'Bulk#' || g, '', 1, 'passed', 'report', now()
             FROM generate_series(1, 19998) AS g`,
          ORG,
          buildIdFor(ORG, 'huge'),
        );
        await upload(suite(passed('one')), { name: 'huge' }).expect(200);
        const res = await upload(suite(passed('two') + passed('three')), { name: 'huge' }).expect(
          413,
        );
        expect(res.body.error).to.equal('too_many');
        expect(await db.testCase.count()).to.equal(20000);
        expect(await reports()).to.equal(2);
      });

      it('refuses a document with a DTD, storing nothing', async () => {
        const xml = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>${suite(passed('a'))}`;
        const res = await upload(xml).expect(400);
        expect(res.body.error).to.equal('not_junit');
        expect(res.body.message).to.not.contain('ENTITY');
        expect(await reports()).to.equal(0);
        expect((await cases()).length).to.equal(0);
      });

      it('answers too deep nesting with 400 too_deep', async () => {
        const xml = '<testsuite name="x">'.repeat(17) + passed('t') + '</testsuite>'.repeat(17);
        expect((await upload(xml).expect(400)).body.error).to.equal('too_deep');
      });

      it('answers 400 not_junit with a fixed message for anything else the parser throws', async () => {
        options = {
          parse: () => {
            throw new Error('secret text from <the document>');
          },
        };
        await restart();
        const res = await upload(suite(passed('a'))).expect(400);
        expect(res.body.error).to.equal('not_junit');
        expect(JSON.stringify(res.body)).to.not.contain('secret');
      });

      it('stores nothing and warns when a document has testcases but none could be read', async () => {
        const res = await upload('<testsuite name="s"><testcase/></testsuite>').expect(200);
        expect(res.body).to.deep.equal({
          stored: 0,
          matched: 0,
          created: 0,
          repeated: false,
          warning: 'no_tests_found',
        });
        expect((await cases()).length).to.equal(0);
      });

      it('refuses an oversized Content-Length with 413 before reading or parsing anything', async () => {
        const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            `${base}/xenon/api/v1/builds/test-results?name=nightly`,
            {
              method: 'POST',
              headers: { 'Content-Type': XML, 'Content-Length': String(10 * 1024 * 1024 + 1) },
            },
            (r) => {
              let body = '';
              r.on('data', (c) => (body += c));
              r.on('end', () => {
                resolve({ status: r.statusCode!, body });
                req.destroy();
              });
            },
          );
          req.on('error', reject);
          req.write('<testsuite');
          // Never finishes the body: the answer must come from the header alone.
        });
        expect(res.status).to.equal(413);
        expect(JSON.parse(res.body).error).to.equal('too_large');
        expect(parsed).to.equal(0);
      });

      it('refuses a chunked body over 10 MiB with 413 while it streams', async () => {
        const res = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            `${base}/xenon/api/v1/builds/test-results?name=nightly`,
            { method: 'POST', headers: { 'Content-Type': XML, 'Transfer-Encoding': 'chunked' } },
            (r) => {
              r.resume();
              resolve(r.statusCode!);
              req.destroy();
            },
          );
          req.on('error', () => undefined);
          const chunk = Buffer.alloc(1024 * 1024, 'a');
          let sent = 0;
          const pump = () => {
            while (sent < 12) {
              sent++;
              if (!req.write(chunk)) return req.once('drain', pump);
            }
            req.end();
          };
          pump();
          setTimeout(() => reject(new Error('no answer')), 20_000);
        });
        expect(res).to.equal(413);
        expect(parsed).to.equal(0);
      });

      it('takes a JSON report larger than the global JSON limit', async () => {
        const tests = Array.from({ length: 3000 }, (_, i) => ({
          testCase: `Long#${'x'.repeat(40)}${i}`,
          status: 'passed',
        }));
        const body = JSON.stringify({ tests });
        expect(body.length).to.be.greaterThan(100 * 1024);
        await upload(body, { type: JSON_TYPE }).expect(200);
      });

      it('answers 415 for another content type', async () => {
        await upload('hello', { type: 'text/plain' }).expect(415);
        await upload(suite(passed('a')), { type: 'application/octet-stream' }).expect(415);
        expect(await reports()).to.equal(0);
      });

      it('answers 415 for XML or JSON declared in a charset other than UTF-8', async () => {
        await upload(suite(passed('a')), { type: 'application/xml; charset=iso-8859-1' }).expect(
          415,
        );
        await upload('{"tests":[]}', { type: 'application/json; charset=utf-16' }).expect(415);
        await upload(suite(passed('a')), { type: 'text/xml; charset=UTF-8' }).expect(200);
      });

      it('answers 400 for bytes that are not UTF-8', async () => {
        const bytes = Buffer.concat([Buffer.from('<testsuite name="'), Buffer.from([0xff, 0xfe])]);
        await upload(bytes).expect(400);
      });

      it('limits uploads per organisation and minute', async () => {
        options = { rateLimit: { max: 2, windowMs: 60_000 } };
        await restart();
        await upload(suite(passed('a'))).expect(200);
        await upload(suite(passed('b'))).expect(200);
        const res = await upload(suite(passed('c'))).expect(429);
        expect(res.body.error).to.equal('rate_limited');
        expect(Number(res.headers['retry-after'])).to.be.within(1, 60);
        as = ENGINEER_B;
        await upload(suite(passed('c'))).expect(200);
      });

      it('reads one JUnit report at a time and answers 429 when the wait runs out', async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        options = {
          parseWaitMs: 100,
          parse: async (xml: string) => {
            await held;
            return parseJUnit(xml);
          },
        };
        await restart();
        const first = upload(suite(passed('a'))).then((r) => r);
        await sleep(50);
        const second = await upload(suite(passed('b')));
        expect(second.status).to.equal(429);
        expect(second.body.error).to.equal('busy');
        expect(second.headers['retry-after']).to.equal('1');
        release();
        expect((await first).status).to.equal(200);
      });

      it('refuses malformed JSON and invalid fields with fixed messages', async () => {
        const send = (body: string) => upload(body, { type: JSON_TYPE });
        expect((await send('{"tests": [').expect(400)).body.error).to.equal('bad_json');
        const bad = [
          { tests: 'nope' },
          { tests: [{ testCase: '', status: 'passed' }] },
          { tests: [{ testCase: '   ', status: 'passed' }] },
          { tests: [{ testCase: 'a'.repeat(513), status: 'passed' }] },
          { tests: [{ testCase: 'T', status: 'PASSED' }] },
          { tests: [{ testCase: 'T', status: 'passed', durationMs: -1 }] },
          { tests: [{ testCase: 'T', status: 'passed', durationMs: 1.5 }] },
          { tests: [{ testCase: 'T', status: 'passed', startedAt: 'yesterday-ish' }] },
          { tests: [{ testCase: 'T', status: 'passed', suite: 's'.repeat(201) }] },
          { tests: [{ testCase: 'T', status: 'passed', variant: 'v'.repeat(101) }] },
          { tests: [{ testCase: 'T', status: 'passed', message: 5 }] },
          { format: 'junit', tests: [] },
          [],
        ];
        for (const body of bad) {
          const res = await send(JSON.stringify(body)).expect(400);
          expect(res.body.error, JSON.stringify(body)).to.equal('invalid_report');
          expect(res.body.message).to.not.contain('PASSED');
          expect(res.body.message).to.not.contain('yesterday');
        }
        expect(await reports()).to.equal(0);
      });

      it('strips NUL from JSON values and cuts a long message', async () => {
        await upload(
          JSON.stringify({
            tests: [
              {
                testCase: 'Login\u0000#a',
                status: 'failed',
                message: `x\u0000${'m'.repeat(5000)}`,
              },
            ],
          }),
          { type: JSON_TYPE },
        ).expect(200);
        const [row] = await cases();
        expect(row.testId).to.equal('Login#a');
        expect(row.failureMessage).to.have.length(4000);
        expect(row.failureMessage).to.not.contain('\u0000');
      });

      it('stores text holding a lone surrogate, replaced', async () => {
        await upload(
          JSON.stringify({
            tests: [{ testCase: 'Login#\ud800a', status: 'failed', message: 'bad \udc00 text' }],
          }),
          { type: JSON_TYPE },
        ).expect(200);
        const [row] = await cases();
        expect(row.testId).to.equal('Login#\ufffda');
        expect(row.failureMessage).to.equal('bad \ufffd text');
      });

      it('stores a top-level variant holding a lone surrogate, replaced', async () => {
        await upload(
          JSON.stringify({ variant: 'pix\ud800', tests: [{ testCase: 'T#v', status: 'passed' }] }),
          { type: JSON_TYPE },
        ).expect(200);
        expect((await cases())[0].variant).to.equal('pix\ufffd');
      });

      it('requires a build name and refuses one with NUL or over 200 characters', async () => {
        await upload(suite(passed('a')), { name: '' }).expect(400);
        await upload(suite(passed('a')), { name: 'a\u0000b' }).expect(400);
        await upload(suite(passed('a')), { name: 'n'.repeat(201) }).expect(400);
        await upload(suite(passed('a')), { name: 'ok', variant: 'v'.repeat(101) }).expect(400);
        expect(await reports()).to.equal(0);
      });
    });

    describe('build information', () => {
      it('merges given fields and keeps the rest', async () => {
        const first = await putInfo({
          commit: 'abcdef1',
          branch: 'main',
          runUrl: 'https://ci.example.com/run/1',
        }).expect(200);
        expect(first.body).to.deep.equal({
          name: 'nightly',
          info: { commit: 'abcdef1', branch: 'main', runUrl: 'https://ci.example.com/run/1' },
        });
        const second = await putInfo({ pullRequest: 42, provider: 'github' }).expect(200);
        expect(second.body.info).to.deep.equal({
          commit: 'abcdef1',
          branch: 'main',
          pullRequest: 42,
          runUrl: 'https://ci.example.com/run/1',
          provider: 'github',
        });
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build).to.include({ commitSha: 'abcdef1', pullRequest: 42, ciProvider: 'github' });
      });

      it('refuses an http run URL, naming it, and stores nothing of the request', async () => {
        await putInfo({ branch: 'main' }).expect(200);
        const res = await putInfo({
          branch: 'release',
          runUrl: 'http://ci.example.com/run/1',
        }).expect(400);
        expect(res.body.refused).to.deep.equal(['runUrl']);
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build).to.include({ branch: 'main', runUrl: null });
      });

      it('refuses a run URL with a NUL or a lone surrogate (400, nothing stored)', async () => {
        await putInfo({ branch: 'main' }).expect(200);
        for (const runUrl of [
          'https://ci.example.com/run/\u00001',
          'https://ci.example.com/\ud800',
        ]) {
          const res = await putInfo({ branch: 'release', runUrl }).expect(400);
          expect(res.body.refused).to.deep.equal(['runUrl']);
        }
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build).to.include({ branch: 'main', runUrl: null });
      });

      it('refuses a run URL carrying credentials and fields it does not know', async () => {
        const res = await putInfo({
          runUrl: 'https://user:token@ci.example.com/run/1',
          commitSha: 'abcdef1',
        }).expect(400);
        expect(res.body.refused).to.have.members(['runUrl', 'commitSha']);
        expect(JSON.stringify(res.body)).to.not.contain('token');
        expect((await putInfo([1, 2]).expect(400)).body.refused).to.deep.equal(['buildInfo']);
        await request(base)
          .put('/xenon/api/v1/builds/info?name=nightly')
          .set('Content-Type', 'text/plain')
          .send('commit=abcdef1')
          .expect(415);
        expect(await db.build.count()).to.equal(0);
      });

      it('creates the build when no session of it exists yet', async () => {
        await putInfo({ commit: 'abcdef1' }, 'info-only').expect(200);
        expect(await db.build.count({ where: { id: buildIdFor(ORG, 'info-only') } })).to.equal(1);
      });
    });

    describe('who may write', () => {
      it('refuses a viewer on both routes', async () => {
        as = VIEWER;
        await upload(suite(passed('a'))).expect(403);
        await putInfo({ commit: 'abcdef1' }).expect(403);
        expect(await db.build.count()).to.equal(0);
      });

      it("keeps another organisation's upload to the same build name in its own build", async () => {
        await runTest('Login#accepts');
        await upload(suite(failed('accepts'))).expect(200);
        as = ENGINEER_B;
        await upload(suite(passed('accepts'))).expect(200);
        await putInfo({ branch: 'b-branch' }).expect(200);
        expect(await summary(ORG)).to.deep.equal([
          ['Login#accepts', 'android', 1, 'failed', 'report'],
        ]);
        expect(await summary(ORG_B)).to.deep.equal([['Login#accepts', '', 1, 'passed', 'report']]);
        const a = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(a.branch).to.equal(null);
        // Reading the name back as B: B's own build, made by its report, never A's session; its
        // verdict is that report's.
        const asB = await request(base)
          .get('/xenon/api/v1/builds/by-name?name=nightly')
          .expect(200);
        expect(asB.body).to.include({ total: 0, status: 'passed' });
        expect(asB.body.info).to.deep.equal({ branch: 'b-branch' });
        expect(asB.body.tests).to.include({ total: 1, passed: 1, failed: 0 });
        as = ENGINEER;
        const asA = await request(base)
          .get('/xenon/api/v1/builds/by-name?name=nightly')
          .expect(200);
        expect(asA.body).to.include({ total: 1 });
        expect(asA.body.info).to.equal(null);
        expect(asA.body.tests).to.include({ total: 1, failed: 1 });
      });
    });

    describe('audit', () => {
      it('records the build name, format and counts, never failure text or the run URL', async () => {
        await upload(suite(failed('accepts', 'the secret failure')), { name: 'audited' }).expect(
          200,
        );
        await putInfo({ runUrl: 'https://ci.example.com/run/secret-run' }, 'audited').expect(200);
        const mine = await db.auditEvent.findMany({
          where: { targetId: 'audited' },
          orderBy: { id: 'asc' },
        });
        expect(mine.map((r: any) => [r.action, r.outcome, r.targetId])).to.deep.equal([
          ['build.report', 'success', 'audited'],
          ['build.info', 'success', 'audited'],
        ]);
        expect(mine[0].detail).to.deep.include({ format: 'junit', stored: 1, created: 1 });
        expect(mine[0].actorId).to.equal(ENGINEER.actor.id);
        const text = JSON.stringify(mine, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
        expect(text).to.not.contain('secret');
      });
    });
  },
);
