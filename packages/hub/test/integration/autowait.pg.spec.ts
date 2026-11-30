/**
 * Autowait (catalogue AUT-013) through the Hub's WebDriver endpoint: a fake Node runs a fake app
 * whose elements appear, or become enabled, only after a few looks. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { SelectorHealthService } from '../../src/healing/SelectorHealthService';
import { SelfHealing } from '../../src/healing/SelfHealing';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'autowait-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const W3C = 'element-6066-11e4-a52e-4f735466cecf';
const LATE_ID = 'com.app:id/late';
const LOGIN_ID = 'com.app:id/login';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sessionBody = (extra: Record<string, unknown> = {}) => ({
  capabilities: {
    alwaysMatch: { platformName: 'Android', 'appium:appPackage': 'com.app', ...extra },
    firstMatch: [{}],
  },
});
const fast = (extra: Record<string, unknown> = {}) => ({
  'xenon:autowait': { enabled: true, timeoutMs: 2_000, intervalMs: 50, ...extra },
});

(TEST_DATABASE_URL ? describe : describe.skip)('Autowait (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let node: FakeNode;
  /** The late element is found from this many looks on. */
  let lateFoundAt: number;
  let lateLooks: number;
  /** The late element is enabled from this many checks on. */
  let enabledAt: number;
  let enabledChecks: number;
  /** The login button's id: `login` in release 1, `sign_in` in release 2. */
  let release: 1 | 2;

  const wd = () => request(server);
  /** What the client's commands sent after the session started, without the session itself. */
  const sent = (pattern: RegExp) =>
    node.tunnelRequests.filter((r) => pattern.test(r.path.replace(/^\/session\/[^/]+/, '')));

  function page(): string {
    const id = release === 1 ? 'login' : 'sign_in';
    return `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2220]">
      <android.widget.TextView text="Welcome" resource-id="com.app:id/title" bounds="[40,100][1040,180]"/>
      <android.widget.Button text="Sign in" content-desc="Sign in" resource-id="com.app:id/${id}" bounds="[40,500][1040,600]"/>
    </android.widget.FrameLayout></hierarchy>`;
  }

  function fakeApp(r: any): { status: number; value: unknown } | undefined {
    const missing = { status: 404, value: { error: 'no such element', message: 'not found' } };
    if (r.method === 'GET' && /\/source$/.test(r.path)) return { status: 200, value: page() };
    if (r.method === 'POST' && /\/session\/[^/]+\/elements?$/.test(r.path)) {
      const many = r.path.endsWith('/elements');
      const { using, value } = JSON.parse(r.body ?? '{}');
      if (using === 'id' && value === LATE_ID) {
        lateLooks += 1;
        if (lateLooks < lateFoundAt) return many ? { status: 200, value: [] } : missing;
        const el = { [W3C]: 'el-late' };
        return { status: 200, value: many ? [el] : el };
      }
      const button = release === 1 ? 'login' : 'sign_in';
      const hit =
        (using === 'id' && value === `com.app:id/${button}`) ||
        (using === 'xpath' && value.includes(`com.app:id/${button}`));
      if (hit) {
        const el = { [W3C]: `el-${button}` };
        return { status: 200, value: many ? [el] : el };
      }
      return many ? { status: 200, value: [] } : missing;
    }
    if (r.method === 'GET' && /\/element\/el-late\/enabled$/.test(r.path)) {
      enabledChecks += 1;
      return { status: 200, value: enabledChecks >= enabledAt };
    }
    if (r.method === 'GET' && /\/element\/el-odd\/enabled$/.test(r.path)) {
      return { status: 200, value: null };
    }
    if (r.method === 'GET' && /\/element\/el-gone\/enabled$/.test(r.path)) {
      return { status: 404, value: { error: 'stale element reference', message: 'gone' } };
    }
    if (r.method === 'POST' && /\/element\/[^/]+\/(click|clear|value)$/.test(r.path)) {
      return { status: 200, value: null };
    }
    if (r.method === 'GET' && /\/element\/el-[^/]+\/rect$/.test(r.path)) {
      return { status: 200, value: { x: 40, y: 500, width: 1000, height: 100 } };
    }
    if (r.method === 'GET' && /\/attribute\/class$/.test(r.path)) {
      return { status: 200, value: 'android.widget.Button' };
    }
    if (r.method === 'POST' && /\/execute\/sync$/.test(r.path)) {
      return { status: 200, value: 'appium ran it' };
    }
    return undefined;
  }

  async function start() {
    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    const sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      gateway,
      history: new SessionHistory(db),
    });
    const health = new SelectorHealthService({ db, audit: { record: async () => undefined } });
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline: new CommandTimeline(db),
      history: new SessionHistory(db),
      startTimeoutMs: 3_000,
      healing: { engine: new SelfHealing(health, db, true), store: health },
    });
    automation.attach(server);
    app.use(
      '/wd/hub',
      makeWebDriverRouter(
        automation,
        new PrincipalResolver({ bootstrapKey: API_KEY, devMode: false }),
      ),
    );
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    node.appium = fakeApp;
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', os_version: '14' }]);
    await stored;
  }

  async function newSession(extra: Record<string, unknown> = {}) {
    const created = await wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send(sessionBody(extra))
      .expect(200);
    node.tunnelRequests.length = 0;
    return created.body.value.sessionId as string;
  }
  const find = (id: string, value: string, many = false) =>
    wd()
      .post(`/wd/hub/session/${id}/${many ? 'elements' : 'element'}`)
      .set('Authorization', BASIC)
      .send({ using: 'id', value });
  const click = (id: string, el: string) =>
    wd().post(`/wd/hub/session/${id}/element/${el}/click`).set('Authorization', BASIC).send({});
  const execute = (id: string, script: string, args: unknown[] = []) =>
    wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script, args });
  const quit = (id: string) => wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);
  const commandRows = async (name: string) => {
    return (await db.sessionCommand.findMany({ orderBy: { seq: 'asc' } })).filter(
      (r: any) => r.name === name,
    );
  };

  before(() => {
    testDb = createTestDb('autowait_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    lateFoundAt = 3;
    lateLooks = 0;
    enabledAt = 1;
    enabledChecks = 0;
    release = 1;
    for (const table of [
      'selectorFind',
      'selectorEvent',
      'selectorState',
      'healingEvent',
      'locatorFingerprint',
      'sessionCommand',
      'session',
      'build',
      'sessionRequest',
      'deviceLease',
      'device',
      'node',
    ]) {
      await db[table].deleteMany();
    }
    await start();
  });

  afterEach(async () => {
    await node?.crash();
    await automation?.close();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('is off by default: a find that misses answers at once, after one look', async () => {
    const id = await newSession();
    await find(id, LATE_ID).expect(404);
    expect(sent(/^\/element$/)).to.have.length(1);
    const got = await execute(id, 'xe:getAutowaitProperties').expect(200);
    expect(got.body.value).to.include({ enabled: false, timeoutMs: 10_000, intervalMs: 500 });
    await quit(id);
  });

  it('finds an element on the third look, with one timeline entry and no evidence for the misses', async () => {
    const id = await newSession(fast());
    const found = await find(id, LATE_ID).expect(200);
    expect(found.body.value[W3C]).to.equal('el-late');
    const looks = sent(/^\/element$/);
    expect(looks).to.have.length(3);
    // The misses were the Hub's own: the Node takes no failure screenshot for them.
    expect(looks.slice(0, 2).map((r) => r.evidence)).to.deep.equal([false, false]);
    await quit(id);
    const rows = await commandRows('find element');
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ status: 200, id: found.headers['x-xenon-command-id'] });
  });

  it('answers [] for a find of many that never finds anything, after the timeout', async () => {
    const id = await newSession(fast({ timeoutMs: 300 }));
    lateFoundAt = 1_000;
    const began = Date.now();
    const none = await find(id, LATE_ID, true).expect(200);
    expect(none.body.value).to.deep.equal([]);
    // The last look is sent once no other fits before the deadline: the timeout less one interval.
    expect(Date.now() - began).to.be.at.least(200);
    const looks = sent(/^\/elements$/);
    expect(looks.length).to.be.greaterThan(2);
    // Every look but the last is the Hub's; the last is the client's own request.
    expect(looks.slice(0, -1).every((r) => r.evidence === false)).to.equal(true);
    expect(looks[looks.length - 1].evidence).to.equal(undefined);
    await quit(id);
    expect(await commandRows('find elements')).to.have.length(1);
  });

  it("answers a missing element with Appium's own error after the timeout, with its evidence", async () => {
    const id = await newSession(fast({ timeoutMs: 200 }));
    lateFoundAt = 1_000;
    const began = Date.now();
    const missing = await find(id, LATE_ID).expect(404);
    const took = Date.now() - began;
    expect(missing.body.value.error).to.equal('no such element');
    const looks = sent(/^\/element$/);
    expect(looks[looks.length - 1].evidence).to.equal(undefined);
    expect(looks.slice(0, -1).every((r) => r.evidence === false)).to.equal(true);
    // The client's look is the last one, not one more after the deadline: about the timeout.
    expect(looks.filter((r) => r.evidence === undefined)).to.have.length(1);
    expect(took).to.be.at.least(150);
    expect(took).to.be.below(400);
    await quit(id);
  });

  it('looks a second time when the timeout is no longer than the interval', async () => {
    const id = await newSession(fast({ timeoutMs: 300, intervalMs: 500 }));
    lateFoundAt = 1_000;
    await find(id, LATE_ID).expect(404);
    const looks = sent(/^\/element$/);
    expect(looks.map((r) => r.evidence)).to.deep.equal([false, undefined]);
    await quit(id);
  });

  it('stops asking once the client hangs up, and sends no last look', async () => {
    const id = await newSession(fast({ timeoutMs: 5_000 }));
    lateFoundAt = 1_000;
    const port = (server.address() as AddressInfo).port;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: `/wd/hub/session/${id}/element`,
      headers: { Authorization: BASIC, 'Content-Type': 'application/json' },
    });
    req.on('error', () => undefined);
    req.end(JSON.stringify({ using: 'id', value: LATE_ID }));
    await sleep(250);
    req.destroy();
    await sleep(200);
    const asked = sent(/^\/element$/).length;
    expect(asked).to.be.greaterThan(0);
    await sleep(300);
    expect(sent(/^\/element$/)).to.have.length(asked);
    expect(sent(/^\/element$/).every((r) => r.evidence === false)).to.equal(true);
    await quit(id);
  });

  it('waits for an element to be enabled before clicking it', async () => {
    const id = await newSession(fast());
    enabledAt = 3;
    await click(id, 'el-late').expect(200);
    const checks = sent(/\/enabled$/);
    expect(checks).to.have.length(3);
    expect(checks.every((r) => r.evidence === false)).to.equal(true);
    const clicks = sent(/\/click$/);
    expect(clicks).to.have.length(1);
    expect(node.tunnelRequests.indexOf(clicks[0])).to.be.greaterThan(
      node.tunnelRequests.indexOf(checks[2]),
    );
    await quit(id);
    expect(await commandRows('click')).to.have.length(1);
  });

  it('never clicks or types into an element that stayed disabled, and says it timed out', async () => {
    // The Node's screenshot, stubbed: the refused action never reached it.
    let shots = 0;
    const sendCommand = gateway.sendCommand.bind(gateway);
    const supports = gateway.supports.bind(gateway);
    (gateway as any).supports = (nodeId: string, command: string) =>
      command === 'device.screenshot' || supports(nodeId, command as any);
    (gateway as any).sendCommand = (nodeId: string, command: any) =>
      command.commandType === 'device.screenshot'
        ? Promise.resolve({ artifact_id: `refusal-${++shots}` })
        : sendCommand(nodeId, command);
    const id = await newSession(fast({ timeoutMs: 200 }));
    enabledAt = 1_000;
    const message = 'Autowait timed out after 200 ms waiting for element el-late to be enabled';
    const refused = await click(id, 'el-late').expect(400);
    expect(refused.body.value).to.include({ error: 'element not interactable', message });
    await wd()
      .post(`/wd/hub/session/${id}/element/el-late/value`)
      .set('Authorization', BASIC)
      .send({ text: 'secret words' })
      .expect(400);
    expect(sent(/\/(click|value)$/)).to.have.length(0);
    await quit(id);
    // On the timeline with the Hub's own message, which the failure categories read; never
    // with what was typed.
    for (const name of ['click', 'send keys']) {
      const rows = await commandRows(name);
      expect(rows, name).to.have.length(1);
      expect(rows[0]).to.include({ status: 400, error: 'element not interactable', message });
      expect(rows[0].screenshotArtifactId, name).to.match(/^refusal-\d$/);
    }
    expect(shots).to.equal(2);
    const all = JSON.stringify(await db.sessionCommand.findMany());
    expect(all).to.not.contain('secret words');
  });

  it('skips the enabled check for an excluded command, and for an element the device cannot read', async () => {
    const id = await newSession(fast({ excludeEnabledCheck: ['click'] }));
    enabledAt = 1_000;
    await click(id, 'el-late').expect(200);
    expect(sent(/\/enabled$/)).to.have.length(0);
    // A clear is still checked; for a stale element it goes on at once, and Appium answers it.
    await wd()
      .post(`/wd/hub/session/${id}/element/el-gone/clear`)
      .set('Authorization', BASIC)
      .send({})
      .expect(200);
    expect(sent(/el-gone\/enabled$/)).to.have.length(1);
    // Only `false` is waited on: any other answer lets the action go on to Appium at once.
    await wd()
      .post(`/wd/hub/session/${id}/element/el-odd/clear`)
      .set('Authorization', BASIC)
      .send({})
      .expect(200);
    expect(sent(/el-odd\/enabled$/)).to.have.length(1);
    expect(sent(/el-odd\/clear$/)).to.have.length(1);
    await quit(id);
  });

  it('heals a renamed locator only after the wait for it ran out', async () => {
    const id = await newSession(fast({ timeoutMs: 300 }));
    await find(id, LOGIN_ID).expect(200);
    for (let i = 0; i < 100 && (await db.locatorFingerprint.count()) === 0; i++) await sleep(50);
    expect(await db.locatorFingerprint.count()).to.equal(1);

    release = 2;
    node.tunnelRequests.length = 0;
    const healed = await find(id, LOGIN_ID).expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('Fuzzy XML');
    const clientLook = node.tunnelRequests.findIndex(
      (r) => r.evidence === undefined && /\/element$/.test(r.path),
    );
    const firstSource = node.tunnelRequests.findIndex((r) => /\/source$/.test(r.path));
    expect(clientLook).to.be.greaterThan(1);
    expect(firstSource).to.be.greaterThan(clientLook);
    await quit(id);
  });

  it('get answers what set stored, under every name; a bad set changes nothing', async () => {
    const id = await newSession();
    const set = await execute(id, 'plugin: setWaitPluginProperties', [
      { enabled: true, timeout: 1234, intervalBetweenAttempts: 100 },
    ]).expect(200);
    const stored = {
      enabled: true,
      timeoutMs: 1234,
      intervalMs: 100,
      intervalBetweenAttemptsMs: 100,
      excludeEnabledCheck: [],
    };
    expect(set.body.value).to.deep.equal(stored);
    expect(
      (await execute(id, 'xenon: getAutowaitProperties').expect(200)).body.value,
    ).to.deep.equal(stored);
    await execute(id, 'xe:setAutowaitProperties', [{ excludeEnabledCheck: ['clear'] }]).expect(200);
    const after = await execute(id, 'plugin: getWaitPluginProperties').expect(200);
    expect(after.body.value).to.deep.equal({ ...stored, excludeEnabledCheck: ['clear'] });

    const bad = await execute(id, 'xe:setAutowaitProperties', [{ timeoutMs: 'soon' }]).expect(400);
    expect(bad.body.value.error).to.equal('invalid argument');
    expect((await execute(id, 'xe:getAutowaitProperties')).body.value.timeoutMs).to.equal(1234);
    const refusedId = bad.headers['x-xenon-command-id'];
    expect(refusedId).to.be.a('string');
    // None of them reached Appium; another plugin: script still does.
    expect(sent(/\/execute\/sync$/)).to.have.length(0);
    const other = await execute(id, 'plugin: somethingElse').expect(200);
    expect(other.body.value).to.equal('appium ran it');
    expect(sent(/\/execute\/sync$/)).to.have.length(1);
    await quit(id);
    // The refused set is on the timeline, as a note that says nothing changed.
    const note = await db.sessionCommand.findUnique({ where: { id: refusedId } });
    expect(note).to.include({ kind: 'note', name: 'autowait', status: 400 });
    expect(note.message).to.contain('nothing changed');
  });

  it("turns autowait on with the wait plugin's set, unless it says enabled: false", async () => {
    const id = await newSession();
    const on = await execute(id, 'plugin: setWaitPluginProperties', [{ timeout: 500 }]).expect(200);
    expect(on.body.value).to.include({ enabled: true, timeoutMs: 500 });
    // Our own name changes only what it names.
    await execute(id, 'xe:setAutowaitProperties', [{ enabled: false }]).expect(200);
    const still = await execute(id, 'xe:setAutowaitProperties', [{ timeoutMs: 700 }]).expect(200);
    expect(still.body.value).to.include({ enabled: false, timeoutMs: 700 });
    const off = await execute(id, 'plugin: setWaitPluginProperties', [
      { enabled: false, timeout: 900 },
    ]).expect(200);
    expect(off.body.value).to.include({ enabled: false, timeoutMs: 900 });
    await execute(id, 'plugin: setWaitPluginProperties', [{}]).expect(200);
    lateFoundAt = 2;
    await find(id, LATE_ID).expect(200);
    expect(sent(/^\/element$/)).to.have.length(2);
    await quit(id);
  });

  it('refuses a malformed xenon:autowait before any device is leased', async () => {
    const refused = await wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send(sessionBody({ 'xenon:autowait': { enabled: 'maybe' } }))
      .expect(400);
    expect(refused.body.value.error).to.equal('invalid argument');
    expect(await db.deviceLease.count()).to.equal(0);
  });
});
