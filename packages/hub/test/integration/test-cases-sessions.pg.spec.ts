/**
 * Sessions that name a test become its test cases
 * (docs/superpowers/specs/2026-12-06-test-case-results-design.md): linked when granted, settled
 * when they end, `not_run` when they never get a device. Against a real Postgres; skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import * as sinon from 'sinon';
import request from 'supertest';
import { DeviceState } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID, BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TestCaseService, buildIdFor, testCaseKey } from '../../src/testcases/TestCaseService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const ME_BY_COOKIE = { ...ME, via: 'cookie' as const };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Test cases fed by sessions (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let testCases: TestCaseService;
    let history: SessionHistory;
    let sessions: LeasedSessionService;
    let grant: () => Promise<Record<string, unknown>>;

    before(() => {
      testDb = createTestDb('test_cases_sessions_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    const device = (udid: string, platform = 'android') =>
      db.device.create({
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

    const cases = () =>
      db.testCase.findMany({
        orderBy: [{ testId: 'asc' }, { attempt: 'asc' }],
        include: { sessions: { orderBy: { role: 'asc' } } },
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

    describe('lease-only sessions', () => {
      beforeEach(async () => {
        await clean();
        await device('pixel-1');
        await device('pixel-2');
        grant = async () => ({});
        testCases = new TestCaseService({ db });
        history = new SessionHistory(db, { testCases });
        sessions = new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          history,
          testCases,
          maxGrantAttempts: 1,
          gateway: { sendCommand: () => grant() },
        });
      });

      it('a session naming a test and a build is one test case, passed after it ends', async () => {
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Login#works',
          'xenon:suite': 'Login',
        });
        expect(created.status).to.equal('ALLOCATED');
        let rows = await cases();
        expect(rows).to.have.length(1);
        expect(rows[0]).to.include({
          buildId: buildIdFor(ORG, 'nightly'),
          testId: 'Login#works',
          suite: 'Login',
          variant: 'android',
          attempt: 1,
          status: 'running',
        });
        expect(rows[0].sessions.map((l: any) => [l.sessionId, l.role, l.fromAt])).to.deep.equal([
          [created.sessionId, null, null],
        ]);

        await sessions.end(created.sessionId, ORG);
        rows = await cases();
        expect(rows[0].status).to.equal('passed');
        expect(rows[0].endedAt).to.be.instanceOf(Date);
      });

      it('a session that ends failed fails its test case', async () => {
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Checkout#pays',
        });
        await sessions.end(created.sessionId, ORG, 'assertion failed', 'failed');
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Checkout#pays', 'failed'],
        ]);
      });

      it('xenon:buildInfo on two sessions of one build merges into the build', async () => {
        await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:buildInfo': { commit: 'abc1234', branch: 'main', provider: 'github' },
        });
        await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          // A refused field is dropped; the rest still merge.
          'xenon:buildInfo': { branch: 'feature/login', pullRequest: 'not-a-number' },
        });
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build).to.include({
          commitSha: 'abc1234',
          branch: 'feature/login',
          ciProvider: 'github',
          pullRequest: null,
        });
      });

      it('a request that times out in the queue leaves a not_run attempt', async () => {
        const queued = await sessions.create(
          ME,
          { platformName: 'iOS', 'xenon:build': 'nightly', 'xenon:testCase': 'Login#works' },
          { queueTimeoutMs: 50 },
        );
        expect(queued.status).to.equal('QUEUED');
        await sleep(150);
        await sessions.dispatch();
        expect((await sessions.get(queued.sessionId, ORG))!.status).to.equal('TIMED_OUT');
        const rows = await cases();
        expect(rows).to.have.length(1);
        expect(rows[0]).to.include({
          buildId: buildIdFor(ORG, 'nightly'),
          testId: 'Login#works',
          variant: 'ios',
          attempt: 1,
          status: 'not_run',
        });
        expect(rows[0].sessions).to.have.length(0);
        expect(await db.session.count()).to.equal(0);
      });

      it('a cancelled or refused request leaves a not_run attempt too', async () => {
        const queued = await sessions.create(ME, {
          platformName: 'iOS',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Cancelled',
        });
        await sessions.end(queued.sessionId, ORG);
        grant = async () => {
          throw new Error('refused');
        };
        const refused = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Refused',
        });
        expect(refused.status).to.equal('FAILED');
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.variant, r.status])).to.deep.equal([
          ['Cancelled', 'ios', 'not_run'],
          ['Refused', 'android', 'not_run'],
        ]);
      });

      it('two phones of one test that never get a device leave one not_run attempt', async () => {
        const caps = (role: string) => ({
          platformName: 'iOS',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Chat#delivers',
          'xenon:role': role,
        });
        const sender = await sessions.create(ME, caps('sender'));
        const receiver = await sessions.create(ME, caps('receiver'));
        await sessions.end(sender.sessionId, ORG);
        await sessions.end(receiver.sessionId, ORG);
        let rows = await cases();
        expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([[1, 'not_run']]);

        // Asked again after that settled: the next attempt.
        const retry = await sessions.create(ME, caps('sender'));
        await sessions.end(retry.sessionId, ORG);
        rows = await cases();
        expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([
          [1, 'not_run'],
          [2, 'not_run'],
        ]);
      });

      it('the Hub clock minutes off the database clock either way still leaves one not_run per attempt', async () => {
        // A request's waiting begins on the database's clock (`queued_at`); a Hub's own clock off
        // it must not split the two phones into two attempts, nor fold the retry into the first.
        const caps = (role: string) => ({
          platformName: 'iOS',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Chat#delivers',
          'xenon:role': role,
        });
        for (const offsetMs of [-10 * 60_000, 10 * 60_000]) {
          await db.testCase.deleteMany();
          await db.sessionRequest.deleteMany();
          await db.build.deleteMany();
          const clock = sinon.useFakeTimers({
            now: Date.now() + offsetMs,
            toFake: ['Date'],
            shouldAdvanceTime: true,
          });
          try {
            const sender = await sessions.create(ME, caps('sender'));
            const receiver = await sessions.create(ME, caps('receiver'));
            await sessions.end(sender.sessionId, ORG);
            await sessions.end(receiver.sessionId, ORG);
            const retry = await sessions.create(ME, caps('sender'));
            await sessions.end(retry.sessionId, ORG);
          } finally {
            clock.restore();
          }
          const rows = await cases();
          expect(
            rows.map((r: any) => [r.attempt, r.status]),
            `Hub clock ${offsetMs} ms off`,
          ).to.deep.equal([
            [1, 'not_run'],
            [2, 'not_run'],
          ]);
        }
      });

      it('a phone that never gets a device adds no not_run on top of a running test', async () => {
        const caps = (platformName: string, role: string) => ({
          platformName,
          'xenon:build': 'nightly',
          'xenon:testCase': 'Chat#delivers',
          'xenon:testVariant': 'pair',
          'xenon:role': role,
        });
        const sender = await sessions.create(ME, caps('Android', 'sender'));
        const receiver = await sessions.create(ME, caps('iOS', 'receiver'));
        await sessions.end(receiver.sessionId, ORG);
        let rows = await cases();
        expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([[1, 'running']]);

        await sessions.end(sender.sessionId, ORG);
        rows = await cases();
        expect(rows.map((r: any) => [r.attempt, r.status])).to.deep.equal([[1, 'passed']]);
      });

      it('a manual session naming a test is never a test case', async () => {
        const created = await sessions.create(
          ME_BY_COOKIE,
          { platformName: 'Android', 'xenon:build': 'nightly', 'xenon:testCase': 'Login#works' },
          { manual: true },
        );
        expect(created.status).to.equal('ALLOCATED');
        await sessions.end(created.sessionId, ORG);
        const queued = await sessions.create(
          ME_BY_COOKIE,
          { platformName: 'iOS', 'xenon:testCase': 'Login#works' },
          { manual: true },
        );
        await sessions.end(queued.sessionId, ORG);
        expect(await cases()).to.deep.equal([]);
      });

      it('a session group with one test is one test case linked by role', async () => {
        const group = await sessions.createGroup(ME, [
          {
            role: 'sender',
            capabilities: {
              platformName: 'Android',
              'xenon:build': 'nightly',
              'xenon:testCase': 'Chat#delivers',
            },
          },
          {
            role: 'receiver',
            capabilities: {
              platformName: 'Android',
              'xenon:build': 'nightly',
              'xenon:testCase': 'Chat#delivers',
            },
          },
        ]);
        expect(group.status).to.equal('ALLOCATED');
        let rows = await cases();
        expect(rows).to.have.length(1);
        expect(rows[0].sessions.map((l: any) => l.role)).to.deep.equal(['receiver', 'sender']);
        const bySession = Object.fromEntries(
          rows[0].sessions.map((l: any) => [l.sessionId, l.role]),
        );
        for (const m of group.members) expect(bySession[m.sessionId]).to.equal(m.role);

        await sessions.endGroup(group.groupId, ORG);
        rows = await cases();
        expect(rows[0].status).to.equal('passed');
      });

      it('a waiting session group with one test leaves one not_run attempt', async () => {
        const member = { platformName: 'iOS', 'xenon:build': 'nightly', 'xenon:testCase': 'Chat' };
        const group = await sessions.createGroup(ME, [
          { role: 'sender', capabilities: member },
          { role: 'receiver', capabilities: member },
        ]);
        expect(group.status).to.equal('QUEUED');
        await sessions.endGroup(group.groupId, ORG);
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([['Chat', 'not_run']]);
      });

      it('a session with no test capability writes no test case and no link', async () => {
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
        });
        await sessions.end(created.sessionId, ORG);
        const queued = await sessions.create(ME, { platformName: 'iOS', 'xenon:build': 'nightly' });
        await sessions.end(queued.sessionId, ORG);
        expect(await db.testCase.count()).to.equal(0);
        expect(await db.testCaseSession.count()).to.equal(0);
      });

      it('a 600-character xenon:testCase still starts the session, with no test case', async () => {
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'x'.repeat(600),
        });
        expect(created.status).to.equal('ALLOCATED');
        expect(await db.session.findUnique({ where: { id: created.sessionId } })).to.include({
          status: 'running',
        });
        expect(await db.testCase.count()).to.equal(0);
      });

      it('a session the Hub restart orphaned fails its test case', async () => {
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Login#works',
        });
        await db.deviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 60_000) } });
        expect(await new SessionHistory(db, { testCases }).recoverOrphans()).to.equal(1);
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#works', 'failed'],
        ]);
        expect(rows[0].sessions[0].sessionId).to.equal(created.sessionId);
      });

      it('a test case that cannot be written never loses the session row or its end', async () => {
        const broken = {
          linkSession: async (tx: any) => {
            // A failed statement, as a real database error would leave the transaction.
            await tx.$executeRawUnsafe('SELECT * FROM no_such_table');
            return { testCaseId: '' };
          },
          sessionEnded: async (tx: any) => {
            await tx.$executeRawUnsafe('SELECT * FROM no_such_table');
          },
        };
        sessions = new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          history: new SessionHistory(db, { testCases: broken }),
          maxGrantAttempts: 1,
          gateway: { sendCommand: () => grant() },
        });
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Login#works',
        });
        expect(await db.session.findUnique({ where: { id: created.sessionId } })).to.include({
          status: 'running',
        });
        await sessions.end(created.sessionId, ORG, 'assertion failed', 'failed');
        expect(await db.session.findUnique({ where: { id: created.sessionId } })).to.include({
          status: 'failed',
        });
      });

      describe('a test key another transaction holds', () => {
        let lines: string[];
        beforeEach(() => {
          lines = [];
          sinon.stub(console, 'warn').callsFake((line: unknown) => void lines.push(String(line)));
        });
        afterEach(() => sinon.restore());

        /**
         * Holds the key from another connection for `ms`; resolves once it is held, with the
         * holder's own end (wrapped: an async function returning a promise would wait for it).
         */
        async function holdKey(key: string, ms: number): Promise<{ released: Promise<void> }> {
          let held!: () => void;
          const isHeld = new Promise<void>((resolve) => (held = resolve));
          const holder = db.$transaction(
            async (tx: any) => {
              await tx.$queryRawUnsafe(
                `SELECT pg_advisory_xact_lock(hashtext('xenon.test-case'), hashtext($1))::text`,
                key,
              );
              held();
              await sleep(ms);
            },
            { maxWait: 5_000, timeout: ms + 10_000 },
          );
          await isHeld;
          return { released: holder };
        }

        it('the end fails fast on it, and the session still ends, its test left running', async () => {
          const created = await sessions.create(ME, {
            platformName: 'Android',
            'xenon:build': 'nightly',
            'xenon:testCase': 'Login#works',
          });
          const { released } = await holdKey(
            testCaseKey(ORG, buildIdFor(ORG, 'nightly'), 'Login#works', 'android'),
            7_000,
          );
          const started = Date.now();
          await sessions.end(created.sessionId, ORG);
          expect(Date.now() - started).to.be.lessThan(4_000);
          expect(await db.session.findUnique({ where: { id: created.sessionId } })).to.include({
            status: 'success',
          });
          expect((await cases())[0].status).to.equal('running');
          expect(
            lines.some((l) => l.includes('could not record its test case end')),
            lines.join('\n'),
          ).to.equal(true);
          await released;
        });

        it('the start fails fast on it, and the session still starts, with no test case', async () => {
          await db.build.create({
            data: { id: buildIdFor(ORG, 'nightly'), name: 'nightly', organizationId: ORG },
          });
          const { released } = await holdKey(
            testCaseKey(ORG, buildIdFor(ORG, 'nightly'), 'Login#works', 'android'),
            7_000,
          );
          const started = Date.now();
          const created = await sessions.create(ME, {
            platformName: 'Android',
            'xenon:build': 'nightly',
            'xenon:testCase': 'Login#works',
          });
          expect(Date.now() - started).to.be.lessThan(4_000);
          expect(created.status).to.equal('ALLOCATED');
          expect(await db.session.findUnique({ where: { id: created.sessionId } })).to.include({
            status: 'running',
          });
          expect(await db.testCase.count()).to.equal(0);
          expect(
            lines.some((l) => l.includes('could not record its test case start')),
            lines.join('\n'),
          ).to.equal(true);
          await released;
        });

        it('a report holding the build keeps neither the start nor its test link waiting; only the build info is skipped', async () => {
          const buildId = buildIdFor(ORG, 'nightly');
          await db.build.create({ data: { id: buildId, name: 'nightly', organizationId: ORG } });
          // As a report storing a big file does: the build's row held for seconds.
          let held!: () => void;
          const isHeld = new Promise<void>((resolve) => (held = resolve));
          const released = db.$transaction(
            async (tx: any) => {
              await tx.$queryRawUnsafe(
                `SELECT 1 FROM "Build" WHERE id = $1 FOR NO KEY UPDATE`,
                buildId,
              );
              held();
              await sleep(6_000);
            },
            { maxWait: 5_000, timeout: 20_000 },
          );
          await isHeld;
          const started = Date.now();
          const created = await sessions.create(ME, {
            platformName: 'Android',
            'xenon:build': 'nightly',
            'xenon:testCase': 'Login#works',
            'xenon:buildInfo': { commit: 'abc1234' },
          });
          expect(Date.now() - started).to.be.lessThan(4_000);
          expect(created.status).to.equal('ALLOCATED');
          const rows = await cases();
          expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
            ['Login#works', 'running'],
          ]);
          expect(rows[0].sessions.map((l: any) => l.sessionId)).to.deep.equal([created.sessionId]);
          expect(
            lines.some((l) => l.includes('could not record its build information')),
            lines.join('\n'),
          ).to.equal(true);
          await released;
          expect((await db.build.findUnique({ where: { id: buildId } })).commitSha).to.equal(null);
        });

        it('a report that holds the build and then wants the linking session key does not deadlock with it', async () => {
          const buildId = buildIdFor(ORG, 'nightly');
          const key = testCaseKey(ORG, buildId, 'Login#works', 'android');
          await db.build.create({ data: { id: buildId, name: 'nightly', organizationId: ORG } });
          // As a report does: the build's row, then the keys, here the one the session links under,
          // asked for once the session holds it (so a session then waiting on the row would close
          // a cycle).
          let held!: () => void;
          const isHeld = new Promise<void>((resolve) => (held = resolve));
          const report = db.$transaction(
            async (tx: any) => {
              await tx.$queryRawUnsafe(
                `SELECT 1 FROM "Build" WHERE id = $1 FOR NO KEY UPDATE`,
                buildId,
              );
              held();
              for (let i = 0; i < 80; i++) {
                const [{ n }]: Array<{ n: number }> = await tx.$queryRawUnsafe(
                  `SELECT count(*)::int AS n FROM pg_locks
                    WHERE locktype = 'advisory' AND granted AND objsubid = 2
                      AND pid <> pg_backend_pid()
                      AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
                  key,
                );
                if (n > 0) break;
                await sleep(25);
              }
              await tx.$queryRawUnsafe(
                `SELECT pg_advisory_xact_lock(hashtext('xenon.test-case'), hashtext($1))::text`,
                key,
              );
            },
            { maxWait: 5_000, timeout: 20_000 },
          );
          await isHeld;
          const created = await sessions.create(ME, {
            platformName: 'Android',
            'xenon:build': 'nightly',
            'xenon:testCase': 'Login#works',
            'xenon:buildInfo': { commit: 'abc1234' },
          });
          await report;
          expect(
            lines.filter((l) => l.includes('40P01')),
            lines.join('\n'),
          ).to.deep.equal([]);
          const rows = await cases();
          expect(rows[0].sessions.map((l: any) => l.sessionId)).to.deep.equal([created.sessionId]);
        });

        it("a failed test still fails the end when the open test's key is held", async () => {
          const created = await sessions.create(ME, {
            platformName: 'Android',
            'xenon:build': 'nightly',
          });
          const id = created.sessionId;
          const ref = (testCase: string) => ({ testCase, suite: null, role: null, variant: null });
          await testCases.openWindow(ORG, id, ref('Pay#cards'));
          await testCases.closeWindow(ORG, id, { status: 'failed', message: null });
          await testCases.openWindow(ORG, id, ref('Pay#refunds'));
          const { released } = await holdKey(
            testCaseKey(ORG, buildIdFor(ORG, 'nightly'), 'Pay#refunds', 'android'),
            7_000,
          );
          const started = Date.now();
          expect(await testCases.failedForEnd(ORG, id)).to.equal(true);
          expect(Date.now() - started).to.be.lessThan(4_000);
          // Left open, for the session's end to close.
          expect(
            await db.testCaseSession.count({ where: { sessionId: id, status: null } }),
          ).to.equal(1);
          await released;
        });
      });

      it('without a test case service, sessions write nothing new', async () => {
        sessions = new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          history: new SessionHistory(db),
          maxGrantAttempts: 1,
          gateway: { sendCommand: () => grant() },
        });
        const created = await sessions.create(ME, {
          platformName: 'Android',
          'xenon:build': 'nightly',
          'xenon:testCase': 'Login#works',
          'xenon:buildInfo': { commit: 'abc1234' },
        });
        await sessions.end(created.sessionId, ORG);
        const queued = await sessions.create(ME, {
          platformName: 'iOS',
          'xenon:testCase': 'Login#works',
        });
        await sessions.end(queued.sessionId, ORG);
        expect(await db.testCase.count()).to.equal(0);
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build.commitSha).to.equal(null);
      });
    });

    describe('/wd/hub sessions', () => {
      const API_KEY = 'wd-key';
      const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
      let server: http.Server;
      let gateway: NodeGateway;
      let automation: AutomationService;
      let node: FakeNode;
      let timeline: CommandTimeline;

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
        sessions = new LeasedSessionService({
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

      it('a session that finds no device in time leaves a not_run attempt', async () => {
        await request(server)
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send({
            capabilities: {
              alwaysMatch: {
                platformName: 'iOS',
                'xenon:queueTimeoutMs': 300,
                'xenon:build': 'nightly',
                'xenon:testCase': 'Login#works',
              },
            },
          })
          .expect(500);
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.variant, r.status])).to.deep.equal([
          ['Login#works', 'ios', 'not_run'],
        ]);
      });

      it('a test identity it cannot read is noted on the timeline, and the session runs', async () => {
        const created = await request(server)
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send({
            capabilities: {
              alwaysMatch: {
                platformName: 'Android',
                'xenon:build': 'nightly',
                'xenon:testCase': 'Login#works',
                'xenon:role': 'r'.repeat(100),
              },
            },
          })
          .expect(200);
        await timeline.flush();
        const row = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        const entries = await db.sessionCommand.findMany({
          where: { sessionId: row.id },
          orderBy: { seq: 'asc' },
        });
        // A note, not a status: the dashboard reads every status entry as a verdict.
        expect(entries.map((e: any) => [e.kind, e.name])).to.deep.equal([
          ['command', 'new session'],
          ['note', 'test identity ignored'],
        ]);
        expect(entries[1].detail).to.equal('xenon:role');
        // The rest of the identity still counts.
        const rows = await cases();
        expect(rows.map((r: any) => [r.testId, r.status])).to.deep.equal([
          ['Login#works', 'running'],
        ]);
        expect(rows[0].sessions[0].role).to.equal(null);
        await request(server)
          .delete(`/wd/hub/session/${created.body.value.sessionId}`)
          .set('Authorization', BASIC)
          .expect(200);
      });

      it('build information it cannot read is noted by field, and the rest is kept', async () => {
        const created = await request(server)
          .post('/wd/hub/session')
          .set('Authorization', BASIC)
          .send({
            capabilities: {
              alwaysMatch: {
                platformName: 'Android',
                'xenon:build': 'nightly',
                'xenon:buildInfo': {
                  commit: 'abc1234',
                  branch: 'main',
                  runUrl: 'http://ci.example.test/run/1',
                },
              },
            },
          })
          .expect(200);
        await timeline.flush();
        const row = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
        const entries = await db.sessionCommand.findMany({
          where: { sessionId: row.id },
          orderBy: { seq: 'asc' },
        });
        expect(entries.map((e: any) => [e.kind, e.name])).to.deep.equal([
          ['command', 'new session'],
          ['note', 'test identity ignored'],
        ]);
        expect(entries[1].detail).to.equal('xenon:buildInfo.runUrl');
        const build = await db.build.findUnique({ where: { id: buildIdFor(ORG, 'nightly') } });
        expect(build).to.include({ commitSha: 'abc1234', branch: 'main', runUrl: null });
        await request(server)
          .delete(`/wd/hub/session/${created.body.value.sessionId}`)
          .set('Authorization', BASIC)
          .expect(200);
      });
    });
  },
);
