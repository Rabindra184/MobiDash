/**
 * Tests that mark their own start and end inside a session
 * (docs/superpowers/specs/2026-12-06-test-case-results-design.md, "How a test tells Xenon"):
 * `xenon: startTest` / `xenon: endTest` through `/wd/hub`, the same pair over REST for a
 * lease-only session, and a failed test failing its session unless the test gave the session's
 * own verdict. Against a real Postgres; skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { DeviceState } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID, BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TestCaseService } from '../../src/testcases/TestCaseService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;

const engineer = (id: string, orgId = ORG): Principal => ({
  orgId,
  actor: { type: 'user', id },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Tests marking their start and end inside a session (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let testCases: TestCaseService;
    let history: SessionHistory;

    before(() => {
      testDb = createTestDb('automation_test_cases_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    const cases = () =>
      db.testCase.findMany({
        orderBy: [{ testId: 'asc' }, { attempt: 'asc' }],
        include: { sessions: { orderBy: { fromAt: 'asc' } } },
      });

    async function clean() {
      await db.testCaseSession.deleteMany();
      await db.testCase.deleteMany();
      await db.sessionCommand.deleteMany();
      await db.session.deleteMany();
      await db.build.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
    }

    describe('xenon: startTest and xenon: endTest through /wd/hub', () => {
      const API_KEY = 'wd-key';
      const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
      let server: http.Server;
      let gateway: NodeGateway;
      let automation: AutomationService;
      let node: FakeNode;
      let timeline: CommandTimeline;
      /** Whether this Hub's AutomationService has test cases at all. */
      let wired = true;

      beforeEach(async () => {
        await clean();
        const app = express();
        server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
        gateway.attach(server);
        testCases = new TestCaseService({ db });
        history = new SessionHistory(db, { testCases });
        const sessions = new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          gateway,
          history,
          testCases,
        });
        timeline = new CommandTimeline(db);
        automation = new AutomationService({
          db,
          gateway,
          sessions,
          timeline,
          history,
          ...(wired ? { testCases } : {}),
          startTimeoutMs: 3_000,
        });
        automation.attach(server);
        app.use(
          '/wd/hub',
          makeWebDriverRouter(
            automation,
            new PrincipalResolver({
              bootstrapKey: API_KEY,
              devMode: false,
              minters: {
                keyById: async () => BOOTSTRAP_PRINCIPAL,
                sessionById: async () => null,
                user: async () => null,
              },
            }),
          ),
        );
        node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
        await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
        const stored = once(gateway, 'inventory');
        node.inventory([{ udid: 'pixel', os_version: '17' }]);
        await stored;
      });

      afterEach(async () => {
        await node?.crash();
        await automation?.close();
        await gateway?.close();
        if (server) await new Promise((resolve) => server.close(resolve));
      });

      async function open(): Promise<{ appiumId: string; sessionId: string }> {
        const created = await request(server)
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send({
            capabilities: { alwaysMatch: { platformName: 'Android', 'xenon:build': 'nightly' } },
          })
          .expect(200);
        const row = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        return { appiumId: created.body.value.sessionId, sessionId: row.id };
      }

      const run = (appiumId: string, script: string, ...args: unknown[]) =>
        request(server)
          .post(`/wd/hub/session/${appiumId}/execute/sync`)
          .set('Authorization', BASIC)
          .send({ script, args });

      const quit = (appiumId: string) =>
        request(server)
          .delete(`/wd/hub/session/${appiumId}`)
          .set('Authorization', BASIC)
          .expect(200);

      const testEntries = async (sessionId: string) => {
        await timeline.flush();
        const rows = await db.sessionCommand.findMany({
          where: { sessionId, kind: 'test' },
          orderBy: { seq: 'asc' },
        });
        return rows.map((e: any) => e.name);
      };

      it('a failed test fails its session, and each test keeps its own verdict', async () => {
        const { appiumId, sessionId } = await open();
        const started = await run(appiumId, 'xenon: startTest', { testCase: 'Login#A' }).expect(
          200,
        );
        expect(started.body.value.testCaseId).to.be.a('string');
        await run(appiumId, 'xenon: endTest', { status: 'passed' }).expect(200);
        await run(appiumId, 'xenon: startTest', { testCase: 'Login#B', suite: 'Login' }).expect(
          200,
        );
        const ended = await run(appiumId, 'xenon: endTest', {
          status: 'failed',
          message: 'expected the inbox, saw the sign-in page',
        }).expect(200);
        expect(ended.body.value.testCaseId).to.be.a('string');
        await quit(appiumId);

        const session = await db.session.findUnique({ where: { id: sessionId } });
        expect(session).to.include({ status: 'failed', failureReason: 'test_failed' });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#A', 'passed'],
          ['Login#B', 'failed'],
        ]);
        expect(rows[1].failureMessage).to.equal('expected the inbox, saw the sign-in page');
        expect(await testEntries(sessionId)).to.deep.equal([
          'Login#A',
          'passed',
          'Login#B',
          'failed',
        ]);
        // The failure message is the test's own output: kept on its test case, never the timeline.
        const all = await db.sessionCommand.findMany({ where: { sessionId } });
        expect(JSON.stringify(all)).to.not.contain('sign-in page');
      });

      it("the test's own session verdict stands over a failed test", async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', 'passed').expect(200);
        await run(appiumId, 'xenon: startTest', 'Login#B').expect(200);
        await run(appiumId, 'xenon: endTest', 'failed').expect(200);
        await run(appiumId, 'xenon: status', { status: 'passed' }).expect(200);
        await quit(appiumId);

        const session = await db.session.findUnique({ where: { id: sessionId } });
        expect(session).to.include({ status: 'success', failureReason: null });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#A', 'passed'],
          ['Login#B', 'failed'],
        ]);
      });

      it('a test still open when a failed test fails the session gets no verdict', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', 'failed').expect(200);
        await run(appiumId, 'xenon: startTest', 'Login#B').expect(200);
        await quit(appiumId);

        const session = await db.session.findUnique({ where: { id: sessionId } });
        expect(session).to.include({ status: 'failed', failureReason: 'test_failed' });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#A', 'failed'],
          ['Login#B', 'unknown'],
        ]);
      });

      it('a session whose tests all passed ends as it always did', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', 'passed').expect(200);
        await quit(appiumId);
        const session = await db.session.findUnique({ where: { id: sessionId } });
        expect(session).to.include({ status: 'success', failureReason: null });
      });

      it('endTest with no test open is an invalid argument', async () => {
        const { appiumId, sessionId } = await open();
        const res = await run(appiumId, 'xenon: endTest', { status: 'passed' }).expect(400);
        expect(res.body.value.error).to.equal('invalid argument');
        expect(res.body.value.message).to.contain('no test is open on this session');
        expect(await testEntries(sessionId)).to.deep.equal([]);
        await quit(appiumId);
      });

      it('startTest with no test id, or endTest with no status, is an invalid argument', async () => {
        const { appiumId } = await open();
        const noId = await run(appiumId, 'xenon: startTest', {}).expect(400);
        expect(noId.body.value.error).to.equal('invalid argument');
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        const noStatus = await run(appiumId, 'xenon: endTest', { status: 'maybe' }).expect(400);
        expect(noStatus.body.value.error).to.equal('invalid argument');
        expect(await cases()).to.have.length(1);
        await quit(appiumId);
      });

      it('a test that failed and then passed on a retry does not fail its session', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', { status: 'failed', message: 'flaked' }).expect(200);
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', 'passed').expect(200);
        await quit(appiumId);
        const session = await db.session.findUnique({ where: { id: sessionId } });
        expect(session).to.include({ status: 'success', failureReason: null });
        expect((await cases()).map((r: any) => [r.attempt, r.status])).to.deep.equal([
          [1, 'failed'],
          [2, 'passed'],
        ]);
      });

      it('a failure message holding NUL keeps its failed verdict and fails the session', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', {
          status: 'failed',
          message: 'saw \u0000 in the field',
        }).expect(200);
        await quit(appiumId);
        expect(await db.session.findUnique({ where: { id: sessionId } })).to.include({
          status: 'failed',
          failureReason: 'test_failed',
        });
        const [tc] = await cases();
        expect(tc).to.include({ status: 'failed', failureMessage: 'saw  in the field' });
      });

      it('a failure message cut at 4000 inside a surrogate pair keeps its failed verdict', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Login#A').expect(200);
        await run(appiumId, 'xenon: endTest', {
          status: 'failed',
          message: 'a'.repeat(3999) + '\u{1F600}',
        }).expect(200);
        await run(appiumId, 'xenon: startTest', 'Login#B').expect(200);
        await run(appiumId, 'xenon: endTest', {
          status: 'failed',
          message: 'lone \ud800 surrogate',
        }).expect(200);
        await quit(appiumId);
        expect(await db.session.findUnique({ where: { id: sessionId } })).to.include({
          status: 'failed',
        });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status, r.failureMessage])).to.deep.equal([
          ['Login#A', 'failed', 'a'.repeat(3999)],
          ['Login#B', 'failed', 'lone \ufffd surrogate'],
        ]);
      });

      it('startTest with a test id holding NUL is an invalid argument, never a 500', async () => {
        const { appiumId } = await open();
        const res = await run(appiumId, 'xenon: startTest', { testCase: 'Login\u0000#A' }).expect(
          400,
        );
        expect(res.body.value.error).to.equal('invalid argument');
        expect(await cases()).to.deep.equal([]);
        await quit(appiumId);
      });

      it('answers the plugin prefix too', async () => {
        const { appiumId } = await open();
        await run(appiumId, 'xe: startTest', { testCase: 'Login#A' }).expect(200);
        await run(appiumId, 'xe:endTest', { status: 'skipped' }).expect(200);
        await quit(appiumId);
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([['Login#A', 'skipped']]);
      });

      it('refuses a test past the 200 a session may open, keeping nothing new', async () => {
        const { appiumId, sessionId } = await open();
        await run(appiumId, 'xenon: startTest', 'Loop#0').expect(200);
        await run(appiumId, 'xenon: endTest', 'passed').expect(200);
        const [first] = await cases();
        // The other 199 windows the suite already opened, as the service writes them.
        const at = new Date();
        await db.testCaseSession.createMany({
          data: Array.from({ length: 199 }, () => ({
            organizationId: ORG,
            testCaseId: first.id,
            sessionId,
            fromAt: at,
            toAt: at,
            status: 'passed',
          })),
        });
        const res = await run(appiumId, 'xenon: startTest', 'Loop#200').expect(400);
        expect(res.body.value.error).to.equal('invalid argument');
        expect(res.body.value.message).to.contain('at most 200');
        expect((await cases()).map((r: any) => r.testId)).to.deep.equal(['Loop#0']);
        await quit(appiumId);
      });

      describe('on a Hub without test cases', () => {
        before(() => {
          wired = false;
        });
        after(() => {
          wired = true;
        });

        it('answers both scripts with an invalid argument, and the quit ends as always', async () => {
          const { appiumId, sessionId } = await open();
          for (const [script, arg] of [
            ['xenon: startTest', 'Login#A'],
            ['xenon: endTest', 'failed'],
          ]) {
            const res = await run(appiumId, script, arg).expect(400);
            expect(res.body.value.error).to.equal('invalid argument');
            expect(res.body.value.message).to.contain('test cases are not available');
          }
          await quit(appiumId);
          const session = await db.session.findUnique({ where: { id: sessionId } });
          expect(session).to.include({ status: 'success', failureReason: null });
          expect(await cases()).to.deep.equal([]);
        });
      });
    });

    describe('POST /xenon/api/v1/sessions/:sessionId/test-cases/start|end', () => {
      let server: http.Server;
      let sessions: LeasedSessionService;
      let principal: Principal;
      const creator = engineer('tester');

      beforeEach(async () => {
        await clean();
        for (const udid of ['pixel-1', 'pixel-2']) {
          await db.device.create({
            data: {
              udid,
              host: 'mac-1',
              nodeId: 'node-1',
              name: udid,
              platform: 'android',
              sdk: '17',
              lifecycleState: DeviceState.AVAILABLE,
              connectionState: 'CONNECTED',
            },
          });
        }
        testCases = new TestCaseService({ db });
        history = new SessionHistory(db, { testCases });
        sessions = new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          history,
          testCases,
          gateway: { sendCommand: async () => ({}) } as any,
        });
        principal = creator;
        const app = express();
        app.use(express.json());
        app.use(
          '/xenon/api/v1/sessions',
          (req, _res, next) => {
            req.principal = principal;
            next();
          },
          makeV1SessionRouter(sessions, undefined, undefined, undefined, { testCases }),
        );
        server = http.createServer(app);
      });

      async function leaseOnly(caps: Record<string, unknown> = {}): Promise<string> {
        const created = await sessions.create(creator, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          ...caps,
        });
        expect(created.status).to.equal('ALLOCATED');
        return created.sessionId;
      }

      const post = (id: string, what: 'start' | 'end', body: unknown) =>
        request(server)
          .post(`/xenon/api/v1/sessions/${id}/test-cases/${what}`)
          .send(body as any);

      it("its creator starts and ends a test on a lease-only session, and it fails the session's end", async () => {
        const id = await leaseOnly();
        const started = await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        expect(started.body.testCaseId).to.be.a('string');
        const ended = await post(id, 'end', { status: 'failed', message: 'declined' }).expect(200);
        expect(ended.body.testCaseId).to.equal(started.body.testCaseId);
        await request(server).delete(`/xenon/api/v1/sessions/${id}`).expect(204);

        const session = await db.session.findUnique({ where: { id } });
        expect(session).to.include({ status: 'failed', failureReason: 'test_failed' });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([['Pay#cards', 'failed']]);
      });

      it('a lease-only end with a failed test closes the open one with no verdict', async () => {
        const id = await leaseOnly();
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await post(id, 'end', { status: 'failed' }).expect(200);
        await post(id, 'start', { testCase: 'Pay#refunds' }).expect(200);
        await request(server).delete(`/xenon/api/v1/sessions/${id}`).expect(204);
        const session = await db.session.findUnique({ where: { id } });
        expect(session).to.include({ status: 'failed', failureReason: 'test_failed' });
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Pay#cards', 'failed'],
          ['Pay#refunds', 'unknown'],
        ]);
      });

      it('still fails the end for a failed test when closing the open one fails', async () => {
        const id = await leaseOnly();
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await post(id, 'end', { status: 'failed' }).expect(200);
        await post(id, 'start', { testCase: 'Pay#refunds' }).expect(200);
        (testCases as any).closeOpenAndSettle = async () => {
          throw Object.assign(new Error('boom'), { code: 'P2010' });
        };
        expect(await testCases.failedForEnd(ORG, id)).to.equal(true);
        // Rolled back to its savepoint: the window is still open, for the end to close.
        const open = await db.testCaseSession.count({
          where: { sessionId: id, fromAt: { not: null }, status: null },
        });
        expect(open).to.equal(1);
        expect(await testCases.failedForEnd(ORG, 'no-such-session')).to.equal(false);
      });

      it("keeps the caller's result when the end names one", async () => {
        const id = await leaseOnly();
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await post(id, 'end', { status: 'failed' }).expect(200);
        await request(server).delete(`/xenon/api/v1/sessions/${id}?result=success`).expect(204);
        const session = await db.session.findUnique({ where: { id } });
        expect(session).to.include({ status: 'success', failureReason: null });
      });

      it('refuses another engineer of the organisation (403) and another organisation (404)', async () => {
        const id = await leaseOnly();
        principal = engineer('someone-else');
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(403);
        await post(id, 'end', { status: 'passed' }).expect(403);
        principal = engineer('tester', 'org_other');
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(404);
        await post(id, 'end', { status: 'passed' }).expect(404);
        expect(await cases()).to.deep.equal([]);
      });

      it('refuses a session that has ended (409 not_running)', async () => {
        const id = await leaseOnly();
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await sessions.end(id, ORG);
        const start = await post(id, 'start', { testCase: 'Pay#refunds' }).expect(409);
        expect(start.body.error).to.equal('not_running');
        const end = await post(id, 'end', { status: 'passed' }).expect(409);
        expect(end.body.error).to.equal('not_running');
      });

      it('refuses a bad body (400), and an end with no test open (409 no_open_test)', async () => {
        const id = await leaseOnly();
        await post(id, 'start', {}).expect(400);
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await post(id, 'end', { status: 'maybe' }).expect(400);
        await post(id, 'end', { status: 'passed' }).expect(200);
        const again = await post(id, 'end', { status: 'passed' }).expect(409);
        expect(again.body.error).to.equal('no_open_test');
      });

      it('refuses a test id, suite or role holding NUL with 400', async () => {
        const id = await leaseOnly();
        await post(id, 'start', { testCase: 'Pay\u0000#cards' }).expect(400);
        await post(id, 'start', { testCase: 'Pay#cards', suite: 'a\u0000' }).expect(400);
        await post(id, 'start', { testCase: 'Pay#cards', role: 'a\u0000' }).expect(400);
        expect(await cases()).to.deep.equal([]);
        await post(id, 'start', { testCase: 'Pay#cards' }).expect(200);
        await post(id, 'end', { status: 'failed', message: 'nul \u0000 here' }).expect(200);
        expect((await cases())[0]).to.include({ status: 'failed', failureMessage: 'nul  here' });
      });

      it('refuses a manual session: it is never a test case (409 manual)', async () => {
        const created = await sessions.create(
          { ...creator, via: 'cookie' },
          { platformName: 'Android' },
          { manual: true },
        );
        expect(created.status).to.equal('ALLOCATED');
        const res = await post(created.sessionId, 'start', { testCase: 'Pay#cards' }).expect(409);
        expect(res.body.error).to.equal('manual');
        const end = await post(created.sessionId, 'end', { status: 'passed' }).expect(409);
        expect(end.body.error).to.equal('manual');
        expect(await cases()).to.deep.equal([]);
      });
    });
  },
);
