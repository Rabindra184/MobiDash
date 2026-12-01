/**
 * The live inspector attached to a running test (docs/adr/0042, amended 2026-11-29), through the
 * Hub's WebDriver endpoint and the v1 session routes, with a fake Node behind the tunnel: who may
 * attach, that reads reach the test's Appium session with evidence off and nothing else, and that
 * the test's timeline and lease do not move. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { SessionInspector } from '../../src/automation/SessionInspector';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_inspect_other';
const W3C = 'element-6066-11e4-a52e-4f735466cecf';
const PAGE = `<hierarchy><android.widget.Button text="Sign in" resource-id="com.app:id/login" bounds="[40,500][1040,600]"/></hierarchy>`;

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Live inspector attached to a running test (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let automation: AutomationService;
    let node: FakeNode;
    const audited: any[] = [];
    const who: Record<string, Principal> = {};
    /** Source reads answer this much later (a slow device). */
    let sourceDelayMs = 0;

    const hub = () => request(server);
    const as = (name: string) => ({ 'x-test-as': name });
    const inspectPath = (sessionId: string, what: string) =>
      `/xenon/api/v1/sessions/${sessionId}/inspect/${what}`;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    async function until(check: () => Promise<boolean>, what: string) {
      for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await sleep(50);
      }
      throw new Error(`timed out waiting for ${what}`);
    }

    /** A fake UiAutomator2 behind the tunnel. */
    function fakeApp(r: any): { status: number; value: unknown; delayMs?: number } | undefined {
      if (r.method === 'GET' && /\/source$/.test(r.path))
        return { status: 200, value: PAGE, delayMs: sourceDelayMs };
      if (r.method === 'GET' && /\/window\/rect$/.test(r.path))
        return { status: 200, value: { x: 0, y: 0, width: 1080, height: 2400 } };
      if (r.method === 'POST' && /\/elements$/.test(r.path)) {
        const { value } = JSON.parse(r.body ?? '{}');
        return {
          status: 200,
          value: value === 'com.app:id/login' ? [{ [W3C]: 'el-login' }] : [],
        };
      }
      if (r.method === 'GET' && /\/element\/el-login\/rect$/.test(r.path))
        return { status: 200, value: { x: 40, y: 500, width: 1000, height: 100 } };
      return undefined;
    }

    before(async () => {
      testDb = createTestDb('inspector_attach_test');
      db = testDb.db;
      await db.organization.upsert({
        where: { id: OTHER },
        create: { id: OTHER, name: 'Other', slug: 'inspect-other' },
        update: {},
      });
      for (const [name, role, org] of [
        ['alice', 'engineer', ORG],
        ['bob', 'engineer', ORG],
        ['carol', 'org_admin', ORG],
        ['viewer', 'viewer', ORG],
        ['stranger', 'org_admin', OTHER],
      ] as const) {
        const user = await db.user.create({ data: { email: `${name}@inspect.test`, name } });
        await db.membership.create({ data: { userId: user.id, organizationId: org, role } });
        who[name] = {
          orgId: org,
          actor: { type: 'user', id: user.id },
          role,
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        };
      }
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      audited.length = 0;
      sourceDelayMs = 0;
      for (const table of [
        'sessionCommand',
        'session',
        'sessionRequest',
        'deviceLease',
        'devicePool',
        'team',
        'device',
        'node',
      ]) {
        await db[table].deleteMany();
      }
      const app = express();
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
      gateway.attach(server);
      const sets = new DeviceSetService(db);
      const sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        selection: sets,
        gateway,
        history: new SessionHistory(db),
      });
      automation = new AutomationService({
        db,
        gateway,
        sessions,
        timeline: new CommandTimeline(db),
        startTimeoutMs: 3_000,
      });
      automation.attach(server);
      const resolver = {
        resolveRequestOutcome: async (req: http.IncomingMessage) => ({
          principal: who[String(req.headers['x-test-as'] ?? '')] ?? null,
        }),
      };
      app.use('/wd/hub', makeWebDriverRouter(automation, resolver as any));
      app.use(
        '/xenon/api/v1/sessions',
        express.json(),
        (req, res, next) => {
          const p = who[String(req.headers['x-test-as'] ?? '')];
          if (!p) return res.status(401).end();
          req.principal = p;
          next();
        },
        makeV1SessionRouter(sessions, undefined, undefined, new CommandTimeline(db), {
          visibility: new TeamVisibility(db),
          inspector: new SessionInspector({
            sessions,
            automation,
            timeoutMs: 300,
            audit: { record: async (e: any) => void audited.push(e) } as any,
          }),
        }),
      );
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      node.appium = fakeApp;
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
      const stored = once(gateway, 'inventory');
      node.inventory([{ udid: 'pixel', os_version: '14' }]);
      await stored;
    });

    afterEach(async () => {
      await node?.crash();
      await automation?.close();
      await gateway?.close();
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    /** Alice's test: its Appium id and the Xenon session that holds the device. */
    async function aliceTest(): Promise<{ appiumId: string; sessionId: string }> {
      const created = await hub()
        .post('/wd/hub/session')
        .set(as('alice'))
        .send({ capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } })
        .expect(200);
      return {
        appiumId: created.body.value.sessionId,
        sessionId: created.headers['x-xenon-session-id'],
      };
    }

    const inspectorRequests = () => node.tunnelRequests.filter((r) => r.evidence === false);

    it("lets the test's creator read its tree, window and finds, without touching the test", async () => {
      const { appiumId, sessionId } = await aliceTest();
      // One command of the test's own, so its timeline is not empty.
      await hub().get(`/wd/hub/session/${appiumId}/source`).set(as('alice')).expect(200);
      // The timeline is written behind the reply: wait for the test's own entries to land.
      await until(async () => (await db.sessionCommand.count()) >= 1, 'the test command');
      await sleep(300);
      const commandsBefore: number = await db.sessionCommand.count();
      // Due for renewal: a command of the test's own now would move the lease's expiry.
      for (const active of (automation as any).active.values()) active.lastRenewedAt = 0;
      const [leaseBefore] = await db.deviceLease.findMany();
      const sentBefore = node.tunnelRequests.length;

      const source = await hub().get(inspectPath(sessionId, 'source')).set(as('alice')).expect(200);
      expect(source.body).to.deep.equal({ source: PAGE, platform: 'android' });
      expect(source.headers['cache-control']).to.equal('no-store');
      const window = await hub().get(inspectPath(sessionId, 'window')).set(as('alice')).expect(200);
      expect(window.body).to.deep.equal({ width: 1080, height: 2400 });
      const found = await hub()
        .post(inspectPath(sessionId, 'find'))
        .set(as('alice'))
        .send({ strategy: 'id', selector: 'com.app:id/login', action: 'tap', text: 'hunter2' })
        .expect(200);
      expect(found.body).to.include({ found: true, count: 1, actionPerformed: 'none' });
      expect(found.body.rect).to.deep.equal({ x: 40, y: 500, width: 1000, height: 100 });
      const none = await hub()
        .post(inspectPath(sessionId, 'find'))
        .set(as('alice'))
        .send({ strategy: 'xpath', selector: '//nothing' })
        .expect(200);
      expect(none.body).to.include({ found: false, count: 0 });

      // Only reads reached the device, each with evidence off; nothing clicked or typed.
      const sent = node.tunnelRequests.slice(sentBefore);
      expect(sent.every((r) => r.evidence === false)).to.equal(true);
      expect(sent.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
        `GET /session/${appiumId}/source`,
        `GET /session/${appiumId}/window/rect`,
        `POST /session/${appiumId}/elements`,
        `GET /session/${appiumId}/element/el-login/rect`,
        `POST /session/${appiumId}/elements`,
      ]);
      expect(JSON.stringify(sent)).to.not.include('hunter2');
      // Not the test's activity: the lease, due for renewal, does not move.
      const [leaseAfter] = await db.deviceLease.findMany();
      expect(leaseAfter.expiresAt.getTime()).to.equal(leaseBefore.expiresAt.getTime());
      // Not the test's commands: one more of the test's own is the only entry added.
      await hub().get(`/wd/hub/session/${appiumId}/source`).set(as('alice')).expect(200);
      await until(
        async () => (await db.sessionCommand.count()) >= commandsBefore + 1,
        'the second test command',
      );
      await sleep(200);
      expect(await db.sessionCommand.count()).to.equal(commandsBefore + 1);
      // And that command, as the test's activity, renewed the lease the reads left alone.
      const [renewed] = await db.deviceLease.findMany();
      expect(renewed.expiresAt.getTime()).to.be.greaterThan(leaseBefore.expiresAt.getTime());
      const timeline = await hub()
        .get(`/xenon/api/v1/sessions/${sessionId}/commands`)
        .set(as('alice'))
        .expect(200);
      expect(JSON.stringify(timeline.body)).to.not.include('/elements');

      // Audited once, as an attach, with no locator in it.
      expect(audited).to.have.length(1);
      expect(audited[0]).to.deep.include({
        orgId: ORG,
        action: 'session.inspector_attach',
        outcome: 'success',
        target: { type: 'session', id: sessionId },
      });
      expect(audited[0].detail).to.deep.include({ udid: 'pixel', creator: true });
      expect(JSON.stringify(audited)).to.not.include('com.app:id/login');
    });

    it('lets an org admin attach, refuses an engineer who did not start the test and a viewer', async () => {
      const { sessionId } = await aliceTest();
      await hub().get(inspectPath(sessionId, 'source')).set(as('carol')).expect(200);
      expect(audited[0].detail.creator).to.equal(false);
      const refused = await hub().get(inspectPath(sessionId, 'source')).set(as('bob')).expect(403);
      expect(refused.body.error).to.equal('forbidden');
      await hub()
        .post(inspectPath(sessionId, 'find'))
        .set(as('viewer'))
        .send({ strategy: 'id', selector: 'x' })
        .expect(403);
      expect(audited.filter((e) => e.outcome === 'failure')).to.have.length(2);
      // Neither refusal reached the device.
      expect(inspectorRequests()).to.have.length(1);
    });

    it("answers another organisation's admin 404, as for a session that does not exist", async () => {
      const { sessionId } = await aliceTest();
      await hub().get(inspectPath(sessionId, 'source')).set(as('stranger')).expect(404);
      await hub().get(inspectPath('no-such-session', 'source')).set(as('alice')).expect(404);
      expect(inspectorRequests()).to.have.length(0);
    });

    it("hides a team pool's test from someone outside the team as 404", async () => {
      const team = await new TeamService(db).create(ORG, {
        name: 'payments',
        members: [{ type: 'user', id: who.alice.actor.id }],
      });
      await new DeviceSetService(db).create(ORG, 'pool', {
        name: 'pay-pool',
        devices: ['pixel'],
        members: [{ type: 'team', id: team.id }],
      });
      const { sessionId } = await aliceTest();
      await hub().get(inspectPath(sessionId, 'source')).set(as('bob')).expect(404);
      // The org admin sees everything, and the creator their own.
      await hub().get(inspectPath(sessionId, 'source')).set(as('carol')).expect(200);
      await sleep(1100);
      await hub().get(inspectPath(sessionId, 'source')).set(as('alice')).expect(200);
    });

    it('allows one source read a second per viewer, with a Retry-After', async () => {
      const { sessionId } = await aliceTest();
      await hub().get(inspectPath(sessionId, 'source')).set(as('alice')).expect(200);
      const limited = await hub()
        .get(inspectPath(sessionId, 'source'))
        .set(as('alice'))
        .expect(429);
      expect(limited.body.error).to.equal('rate_limited');
      expect(Number(limited.headers['retry-after'])).to.be.at.least(1);
      expect(inspectorRequests()).to.have.length(1);
    });

    it('refuses reads once the test has ended, and a Hub-only locator always', async () => {
      const { appiumId, sessionId } = await aliceTest();
      await hub()
        .post(inspectPath(sessionId, 'find'))
        .set(as('alice'))
        .send({ strategy: '-custom:ai-text', selector: 'Sign in' })
        .expect(400);
      await hub().delete(`/wd/hub/session/${appiumId}`).set(as('alice')).expect(200);
      const ended = await hub().get(inspectPath(sessionId, 'window')).set(as('alice')).expect(409);
      expect(ended.body.error).to.equal('session_not_running');
      expect(inspectorRequests()).to.have.length(0);
    });

    it('keeps the session busy until a reply that came after the timeout lands', async () => {
      const { sessionId } = await aliceTest();
      sourceDelayMs = 1200;
      // The Hub stops waiting at 300 ms; the device is still reading.
      await hub().get(inspectPath(sessionId, 'source')).set(as('alice')).expect(504);
      const busy = await hub().get(inspectPath(sessionId, 'window')).set(as('carol')).expect(429);
      expect(busy.body.error).to.equal('inspector_busy');
      await until(
        async () =>
          (await hub().get(inspectPath(sessionId, 'window')).set(as('carol'))).status === 200,
        'the late reply to free the session',
      );
      expect(inspectorRequests().map((r) => r.path.replace(/\/session\/[^/]+/, ''))).to.deep.equal([
        '/source',
        '/window/rect',
      ]);
    });

    it('refuses reads as soon as the session no longer holds its device, before the sweep', async () => {
      const { sessionId } = await aliceTest();
      await hub().get(inspectPath(sessionId, 'window')).set(as('alice')).expect(200);
      await hub().delete(`/xenon/api/v1/sessions/${sessionId}`).set(as('alice')).expect(204);
      const ended = await hub().get(inspectPath(sessionId, 'source')).set(as('alice')).expect(409);
      expect(ended.body.error).to.equal('session_not_running');
      expect(inspectorRequests()).to.have.length(1);
    });

    it('refuses a UiScrollable find with 400 and sends nothing to the device', async () => {
      const { sessionId } = await aliceTest();
      const refused = await hub()
        .post(inspectPath(sessionId, 'find'))
        .set(as('alice'))
        .send({
          strategy: '-android uiautomator',
          selector: 'new UiScrollable(new UiSelector().scrollable(true)).flingToEnd(10)',
        })
        .expect(400);
      expect(refused.body.error).to.equal('invalid_selector');
      expect(inspectorRequests()).to.have.length(0);
    });

    it('audits 50 refusals of one viewer as one row', async () => {
      const { sessionId } = await aliceTest();
      for (let i = 0; i < 50; i++) {
        await hub().get(inspectPath(sessionId, 'source')).set(as('bob')).expect(403);
      }
      expect(audited.filter((e) => e.outcome === 'failure')).to.have.length(1);
    });
  },
);
