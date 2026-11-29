/**
 * Self-healing and Selector Health (docs/adr/0031) through the Hub's WebDriver endpoint: a fake
 * Node runs a fake app behind the tunnel whose login button's id is renamed between releases.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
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
import { makeHealingRouter, makeHealingSettingsRouter } from '../../src/routers/v1-healing.router';
import { HealingSettingsService, type HealingDefaults } from '../../src/healing/HealingSettings';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { SelectorHealthService } from '../../src/healing/SelectorHealthService';
import { SelfHealing, HEAL_COOLDOWN_MS, type HealingTierDeps } from '../../src/healing/SelfHealing';
import { VisionCommands } from '../../src/vision/VisionCommands';
import { NO_PROVIDER, type VisionAi } from '../../src/vision/visionAi';
import type { OcrReader } from '../../src/vision/ocr';
import { fixedAi, type ResolvedAi } from '../../src/ai/AiSettingsService';
import type { LlmQuestion } from '../../src/healing/healingTiers';
import sharp from 'sharp';
import { WebhookEndpointService } from '../../src/webhooks/v1/WebhookEndpointService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'heal-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const LOGIN_ID = 'com.app:id/login';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noOcr: OcrReader = { read: async () => ({ text: '', words: [] }) };

const sessionBody = (extra: Record<string, unknown> = {}) => ({
  capabilities: {
    alwaysMatch: { platformName: 'Android', 'appium:appPackage': 'com.app', ...extra },
    firstMatch: [{}],
  },
});

const W3C = 'element-6066-11e4-a52e-4f735466cecf';

/** A game screen: one view with an id over the whole screen, and nothing in the page under it. */
const CANVAS = `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2220]">
    <android.view.SurfaceView resource-id="com.app:id/canvas" bounds="[0,0][1080,2220]"/>
    <android.widget.EditText text="typed-secret" resource-id="com.app:id/name" bounds="[40,40][1040,120]"/>
  </android.widget.FrameLayout></hierarchy>`;

/** The fake app: release 1 calls the button `login`, release 2 `sign_in`. */
function page(release: 1 | 2 | 'empty' | 'canvas'): string {
  if (release === 'canvas') return CANVAS;
  const button =
    release === 'empty'
      ? ''
      : `<android.widget.Button text="Sign in" content-desc="Sign in" resource-id="com.app:id/${
          release === 1 ? 'login' : 'sign_in'
        }" bounds="[40,500][1040,600]"/>`;
  return `<hierarchy><android.widget.FrameLayout bounds="[0,0][1080,2220]">
    <android.widget.TextView text="Welcome" resource-id="com.app:id/title" bounds="[40,100][1040,180]"/>
    ${button}
  </android.widget.FrameLayout></hierarchy>`;
}

(TEST_DATABASE_URL ? describe : describe.skip)('Self-healing (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let node: FakeNode;
  let health: SelectorHealthService;
  let release: 1 | 2 | 'empty' | 'canvas';
  const audited: any[] = [];
  const aiAudits: any[] = [];
  let screenshot = '';

  const wd = () => request(server);
  const own = () => node.tunnelRequests.filter((r) => r.evidence === false);

  /** A fake UiAutomator2 for the fake app. */
  function fakeApp(r: any): { status: number; value: unknown } | undefined {
    const button =
      release === 'empty' || release === 'canvas' ? null : release === 1 ? 'login' : 'sign_in';
    if (r.method === 'GET' && /\/source$/.test(r.path))
      return { status: 200, value: page(release) };
    if (r.method === 'GET' && /\/screenshot$/.test(r.path))
      return { status: 200, value: screenshot };
    if (/\/actions$/.test(r.path)) return { status: 200, value: null };
    if (r.method === 'POST' && /\/session\/[^/]+\/elements$/.test(r.path)) {
      const { value } = JSON.parse(r.body ?? '{}');
      return {
        status: 200,
        value: value === '//android.view.SurfaceView' ? [{ [W3C]: 'el-canvas' }] : [],
      };
    }
    if (r.method === 'POST' && /\/session\/[^/]+\/element$/.test(r.path)) {
      const { using, value } = JSON.parse(r.body ?? '{}');
      if (using === 'id' && value === 'com.app:id/frame') {
        return { status: 200, value: { 'element-6066-11e4-a52e-4f735466cecf': 'el-frame' } };
      }
      const hit =
        button &&
        ((using === 'id' && value === `com.app:id/${button}`) ||
          (using === 'xpath' && value.includes(`com.app:id/${button}`)));
      return hit
        ? { status: 200, value: { 'element-6066-11e4-a52e-4f735466cecf': `el-${button}` } }
        : { status: 404, value: { error: 'no such element', message: 'not found' } };
    }
    if (r.method === 'GET' && /\/element\/el-frame\/rect$/.test(r.path)) {
      return { status: 200, value: { x: 0, y: 0, width: 1080, height: 2220 } };
    }
    if (r.method === 'GET' && /\/element\/el-[^/]+\/rect$/.test(r.path)) {
      return { status: 200, value: { x: 40, y: 500, width: 1000, height: 100 } };
    }
    if (r.method === 'GET' && /el-canvas\/attribute\/class$/.test(r.path)) {
      return { status: 200, value: 'android.view.SurfaceView' };
    }
    if (r.method === 'GET' && /el-frame\/attribute\/class$/.test(r.path)) {
      return { status: 200, value: 'android.widget.FrameLayout' };
    }
    if (r.method === 'GET' && /\/attribute\/class$/.test(r.path)) {
      return { status: 200, value: 'android.widget.Button' };
    }
    if (r.method === 'POST' && /\/context$/.test(r.path)) return { status: 200, value: null };
    return undefined;
  }

  async function start(selfHealing = true, tiers?: HealingTierDeps, settings?: HealingDefaults) {
    const app = express();
    app.use(express.json());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    const leases = new LeaseService(db);
    const sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      gateway,
      history: new SessionHistory(db),
    });
    health = new SelectorHealthService({
      db,
      audit: { record: async (e: any) => void audited.push(e) },
    });
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline: new CommandTimeline(db),
      history: new SessionHistory(db),
      startTimeoutMs: 3_000,
      healing: {
        engine: new SelfHealing(health, db, selfHealing, tiers),
        store: health,
        ...(settings ? { settings } : {}),
      },
      ...(tiers
        ? { vision: new VisionCommands({ ocr: tiers.ocr ?? noOcr, ai: null, aiOff: NO_PROVIDER }) }
        : {}),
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
    return created.body.value.sessionId as string;
  }
  const find = (id: string, using: string, value: string) =>
    wd().post(`/wd/hub/session/${id}/element`).set('Authorization', BASIC).send({ using, value });
  const quit = (id: string) => wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);

  async function until(check: () => Promise<boolean>, what: string) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  const learnt = () =>
    until(async () => (await db.locatorFingerprint.count()) > 0, 'the fingerprint');

  before(async () => {
    testDb = createTestDb('self_healing_test');
    db = testDb.db;
    screenshot = (
      await sharp({
        create: { width: 1080, height: 2220, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png()
        .toBuffer()
    ).toString('base64');
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    release = 1;
    audited.length = 0;
    aiAudits.length = 0;
    for (const table of [
      'selectorFind',
      'selectorEvent',
      'selectorState',
      'healingEvent',
      'locatorFingerprint',
      'webhookEndpoint',
      'healingSettings',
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
  });

  afterEach(async () => {
    await node?.crash();
    await automation?.close();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('learns a locator, then heals it after the id is renamed, with a heal on the timeline and a webhook', async () => {
    await start();
    await new WebhookEndpointService(db, { allowPrivate: true }).create(
      'org_default',
      { type: 'user', id: 'u1' },
      { url: 'http://127.0.0.1:9/hook', events: ['healing_event'] },
    );
    const id = await newSession();
    await find(id, 'id', LOGIN_ID).expect(200);
    await learnt();
    const [fp] = await db.locatorFingerprint.findMany();
    expect(fp).to.include({
      appId: 'com.app',
      platform: 'android',
      strategy: 'id',
      selector: LOGIN_ID,
    });
    expect(fp.nodeName).to.equal('android.widget.Button');
    expect(fp.attributes).to.include({ 'resource-id': LOGIN_ID, text: 'Sign in' });
    // Learning never costs a failure screenshot: all of it went with evidence off.
    expect(own().map((r) => r.path.replace(/\/session\/[^/]+/, ''))).to.deep.equal([
      '/element/el-login/rect',
      '/element/el-login/attribute/class',
      '/source',
    ]);

    release = 2;
    const healed = await find(id, 'id', LOGIN_ID).expect(200);
    expect(healed.body.value['element-6066-11e4-a52e-4f735466cecf']).to.equal('el-sign_in');
    expect(healed.headers['x-xenon-healed']).to.equal('Fuzzy XML');
    const clientFinds = node.tunnelRequests.filter(
      (r) => r.evidence === undefined && /\/element$/.test(r.path),
    );
    expect(clientFinds).to.have.length(2);
    const probe = own().filter((r) => /\/element$/.test(r.path));
    expect(JSON.parse(probe[0].body!)).to.deep.equal({
      using: 'xpath',
      value: '//android.widget.Button[@resource-id="com.app:id/sign_in"]',
    });

    await until(async () => (await db.healingEvent.count()) === 1, 'the heal');
    const [heal] = await db.healingEvent.findMany();
    expect(heal).to.include({
      strategy: 'id',
      selector: LOGIN_ID,
      healedStrategy: 'xpath',
      tier: 'Fuzzy XML',
      appId: 'com.app',
      commandId: healed.headers['x-xenon-command-id'],
    });
    expect(heal.confidence).to.be.greaterThan(0.6);
    const [delivery]: any[] = await db.$queryRawUnsafe(
      `SELECT event, payload FROM webhook_deliveries WHERE event = 'healing_event'`,
    );
    expect(delivery.payload).to.include({
      originalSelector: LOGIN_ID,
      healedStrategy: 'xpath',
      udid: 'pixel',
      tier: 'Fuzzy XML',
    });

    await quit(id).expect(200);
    const rows = await db.sessionCommand.findMany({ orderBy: { seq: 'asc' } });
    const healRow = rows.find((r: any) => r.kind === 'heal');
    expect(healRow.detail).to.contain('sign_in');
    const findRow = rows.find((r: any) => r.id === healed.headers['x-xenon-command-id']);
    expect(findRow).to.include({ status: 200, name: 'find element' });
    expect(healRow.seq).to.equal(findRow.seq + 1);
  });

  it("holds a heal's own requests to its budget when the device is slow to answer", async () => {
    await start(true, { ocr: noOcr, budgetMs: 1_500 });
    const id = await newSession();
    await find(id, 'id', LOGIN_ID).expect(200);
    await learnt();
    release = 2;
    // The Hub's own candidate finds hang far past the budget; the tunnel would wait minutes.
    node.appiumDelayMs = (r) => (r.evidence === false && /\/element$/.test(r.path) ? 5_000 : 0);
    const started = Date.now();
    await find(id, 'id', LOGIN_ID).expect(404);
    expect(Date.now() - started).to.be.lessThan(3_500);
    expect(own().filter((r) => /\/element$/.test(r.path))).to.have.length(1);
    node.appiumDelayMs = undefined;
    await quit(id);
  });

  it('never heals a locator it has not learnt, and never fetches a page for it', async () => {
    await start();
    const id = await newSession();
    release = 2;
    const missing = await find(id, 'id', LOGIN_ID).expect(404);
    expect(missing.body.value.error).to.equal('no such element');
    expect(own()).to.have.length(0);
    await quit(id);
  });

  it('a wait for an absent element costs one page source per cooldown, and heals nothing', async () => {
    await start();
    const id = await newSession();
    await find(id, 'id', LOGIN_ID).expect(200);
    await learnt();
    node.tunnelRequests.length = 0;
    release = 'empty';
    for (let i = 0; i < 8; i++) await find(id, 'id', LOGIN_ID).expect(404);
    expect(own().filter((r) => /\/source$/.test(r.path))).to.have.length(1);
    // After the cooldown, an unchanged page is not scored again either.
    await sleep(HEAL_COOLDOWN_MS + 100);
    await find(id, 'id', LOGIN_ID).expect(404);
    expect(own().filter((r) => /\/element$/.test(r.path))).to.have.length(0);
    expect(await db.healingEvent.count()).to.equal(0);
    await quit(id);
  });

  it('tries to learn a locator once, even when nothing can be learnt from its element', async () => {
    await start();
    const id = await newSession();
    // The frame has no identity attribute: there is nothing to learn, ever.
    for (let i = 0; i < 5; i++) await find(id, 'id', 'com.app:id/frame').expect(200);
    await sleep(300);
    expect(own()).to.have.length(3);
    expect(await db.locatorFingerprint.count()).to.equal(0);
    await quit(id);
  });

  it('neither learns nor heals in a browser session until it switches to the native context', async () => {
    await start();
    const id = await newSession({ browserName: 'Chrome' });
    await find(id, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(own()).to.have.length(0);
    await wd()
      .post(`/wd/hub/session/${id}/context`)
      .set('Authorization', BASIC)
      .send({ name: 'NATIVE_APP' })
      .expect(200);
    await find(id, 'id', LOGIN_ID).expect(200);
    await learnt();
    await quit(id);
  });

  it("follows the session's own choice over the Hub's default", async () => {
    // The Hub's default is off: a session that says nothing neither learns nor heals ...
    await start(false);
    const quiet = await newSession();
    await find(quiet, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(own()).to.have.length(0);
    await quit(quiet);
    // ... and one that asks for it does both, here through the plugin's healingTiers.
    const asked = await newSession({ 'xe:options': { healingTiers: [1, 2] } });
    await find(asked, 'id', LOGIN_ID).expect(200);
    await learnt();
    release = 2;
    const healed = await find(asked, 'id', LOGIN_ID).expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('Fuzzy XML');
    await quit(asked);
  });

  it("follows the organisation's default over the Hub's, and the session's over both", async () => {
    const settingsAudit: any[] = [];
    const settings = new HealingSettingsService({
      db,
      hubDefault: true,
      audit: { record: async (e: any) => void settingsAudit.push(e) } as any,
    });
    await start(true, undefined, settings);
    // The Hub heals by default; the organisation turns it off ...
    await settings.update(BOOTSTRAP_PRINCIPAL, { enabled: false });
    const quiet = await newSession();
    await find(quiet, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(own()).to.have.length(0);
    await quit(quiet);
    // ... and a session that asks still heals.
    const asked = await newSession({ 'xenon:selfHealing': true });
    await find(asked, 'id', LOGIN_ID).expect(200);
    await learnt();
    await quit(asked);

    // Each change is audited with what it was before and after.
    expect(settingsAudit).to.have.length(1);
    expect(settingsAudit[0]).to.deep.include({
      orgId: 'org_default',
      action: 'healing.settings_update',
      outcome: 'success',
    });
    expect(settingsAudit[0].detail).to.deep.equal({
      enabledBefore: null,
      enabledAfter: false,
      effectiveBefore: true,
      effectiveAfter: false,
    });
  });

  it("an organisation turns healing on over a Hub that is off; a session's no still wins", async () => {
    const onSettings = new HealingSettingsService({ db, hubDefault: false });
    await start(false, undefined, onSettings);
    await onSettings.update(BOOTSTRAP_PRINCIPAL, { enabled: true });
    const declined = await newSession({ 'xenon:selfHealing': false });
    await find(declined, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(own()).to.have.length(0);
    await quit(declined);
    const byOrg = await newSession();
    await find(byOrg, 'id', LOGIN_ID).expect(200);
    await learnt();
    release = 2;
    const healed = await find(byOrg, 'id', LOGIN_ID).expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('Fuzzy XML');
    await quit(byOrg);
  });

  it("reads the organisation's default while Appium starts, so a slow read delays nothing after it", async () => {
    const asked: boolean[] = [];
    const slow: HealingDefaults = {
      enabledFor: async () => {
        // Whether the Node had been told to start Appium when the read began.
        asked.push(node.commands.some((c) => c.command_type === 'automation.start'));
        await sleep(400);
        return false;
      },
    };
    await start(true, undefined, slow);
    const id = await newSession();
    expect(asked).to.deep.equal([false]);
    // The organisation's "off" still applies to the session.
    await find(id, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(own()).to.have.length(0);
    await quit(id);
    // A session that says what it wants is not held up by a read at all.
    const said = await newSession({ 'xenon:selfHealing': true });
    expect(asked).to.have.length(1);
    await quit(said);
  });

  it('serves the settings to members, changes them for org admins only, per organisation', async () => {
    await db.organization.upsert({
      where: { id: 'org_other' },
      create: { id: 'org_other', name: 'Other', slug: 'other' },
      update: {},
    });
    const audits: any[] = [];
    const settings = new HealingSettingsService({
      db,
      hubDefault: true,
      audit: { record: async (e: any) => void audits.push(e) } as any,
    });
    const app = express();
    app.use(express.json());
    let principal: Principal = BOOTSTRAP_PRINCIPAL;
    app.use((req: any, _res, next) => {
      req.principal = principal;
      next();
    });
    app.use('/healing', makeHealingSettingsRouter(settings));
    const api = request(app);
    const as = (role: Principal['role'], orgId = 'org_default'): Principal => ({
      ...BOOTSTRAP_PRINCIPAL,
      orgId,
      role,
      platformAdmin: false,
      actor: { type: 'user', id: `${role}-${orgId}` },
      via: 'cookie',
    });

    expect((await api.get('/healing/settings').expect(200)).body).to.include({
      enabled: null,
      hubDefault: true,
      effective: true,
    });
    principal = as('org_admin');
    const off = (await api.put('/healing/settings').send({ enabled: false }).expect(200)).body;
    expect(off).to.include({ enabled: false, effective: false });
    await api.put('/healing/settings').send({ enabled: 'no' }).expect(400);
    await api.put('/healing/settings').send({}).expect(400);

    // A viewer reads what applies; an engineer may not change it.
    principal = as('viewer');
    expect((await api.get('/healing/settings').expect(200)).body.effective).to.equal(false);
    await api.put('/healing/settings').send({ enabled: true }).expect(403);
    principal = as('engineer');
    await api.put('/healing/settings').send({ enabled: true }).expect(403);
    expect(await settings.enabledFor('org_default')).to.equal(false);

    // Another organisation sees only its own (none), and its change is its own.
    principal = as('org_admin', 'org_other');
    expect((await api.get('/healing/settings').expect(200)).body.enabled).to.equal(null);
    await api.put('/healing/settings').send({ enabled: true }).expect(200);
    expect(await settings.enabledFor('org_default')).to.equal(false);
    expect(await settings.enabledFor('org_other')).to.equal(true);

    // null goes back to the Hub's default.
    principal = as('org_admin');
    expect(
      (await api.put('/healing/settings').send({ enabled: null }).expect(200)).body,
    ).to.include({ enabled: null, effective: true });
    expect(await db.healingSettings.count({ where: { organizationId: 'org_default' } })).to.equal(
      0,
    );
    expect(audits.map((a) => [a.orgId, a.action, a.actor.id])).to.deep.equal([
      ['org_default', 'healing.settings_update', 'org_admin-org_default'],
      ['org_other', 'healing.settings_update', 'org_admin-org_other'],
      ['org_default', 'healing.settings_update', 'org_admin-org_default'],
    ]);
    await db.healingSettings.deleteMany();
  });

  it('caches the organisation default for 30 s, and a change through this Hub at once', async () => {
    let now = 1_000_000;
    const settings = new HealingSettingsService({ db, hubDefault: true, now: () => now });
    expect(await settings.enabledFor('org_default')).to.equal(null);
    // Written by another Hub: not seen until the cache is 30 s old.
    await db.healingSettings.create({ data: { organizationId: 'org_default', enabled: false } });
    expect(await settings.enabledFor('org_default')).to.equal(null);
    now += 30_000;
    expect(await settings.enabledFor('org_default')).to.equal(false);
    await settings.update(BOOTSTRAP_PRINCIPAL, { enabled: true });
    expect(await settings.enabledFor('org_default')).to.equal(true);
    await db.healingSettings.deleteMany();
  });

  it('does nothing when the session turns it off, or in a webview', async () => {
    await start();
    const off = await newSession({ 'xenon:selfHealing': false });
    await find(off, 'id', LOGIN_ID).expect(200);
    await sleep(300);
    expect(await db.locatorFingerprint.count()).to.equal(0);
    await quit(off);

    const id = await newSession();
    await find(id, 'id', LOGIN_ID).expect(200);
    await learnt();
    await wd()
      .post(`/wd/hub/session/${id}/context`)
      .set('Authorization', BASIC)
      .send({ name: 'WEBVIEW_com.app' })
      .expect(200);
    release = 2;
    node.tunnelRequests.length = 0;
    await find(id, 'id', LOGIN_ID).expect(404);
    expect(own()).to.have.length(0);
    await quit(id);
  });

  /** OCR that reads "Play" in the middle of the game screen. */
  const playOcr = (): OcrReader & { reads: number } => ({
    reads: 0,
    async read() {
      this.reads++;
      return {
        text: 'Play',
        words: [{ text: 'Play', x0: 500, y0: 1000, x1: 600, y1: 1050, confidence: 95 }],
      };
    },
  });
  const provider = (over: Partial<ResolvedAi> = {}): ResolvedAi => ({
    target: { provider: 'anthropic', model: 'test-model', apiKey: 'k', allowPrivate: false },
    source: 'organisation',
    diagnosis: true,
    sendScreenshots: true,
    sendPageSource: false,
    ...over,
  });
  const aiAudit = {
    record: async (e: any) => void (e.action === 'session.ai_vision' && aiAudits.push(e)),
  };
  const hubCalls = () => own().map((r) => `${r.method} ${r.path.replace(/\/session\/[^/]+/, '')}`);

  it('heals a text locator on a game screen by OCR with a virtual element the test can click', async () => {
    const ocr = playOcr();
    await start(true, { ocr });
    await new WebhookEndpointService(db, { allowPrivate: true }).create(
      'org_default',
      { type: 'user', id: 'u1' },
      { url: 'http://127.0.0.1:9/hook', events: ['healing_event'] },
    );
    release = 'canvas';
    const id = await newSession();
    const healed = await find(id, 'xpath', '//*[@text="Play"]').expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('OCR');
    const element = healed.body.value[W3C];
    expect(element).to.match(/^omni_heal_ocr_/);
    // The page and the screen, each once, with no failure screenshot for either.
    expect(hubCalls()).to.deep.equal(['GET /source', 'GET /screenshot']);
    expect(ocr.reads).to.equal(1);

    const rect = await wd()
      .get(`/wd/hub/session/${id}/element/${element}/rect`)
      .set('Authorization', BASIC)
      .expect(200);
    expect(rect.body.value).to.deep.equal({ x: 500, y: 1000, width: 100, height: 50 });
    const text = await wd()
      .get(`/wd/hub/session/${id}/element/${element}/text`)
      .set('Authorization', BASIC)
      .expect(200);
    expect(text.body.value).to.equal('Play');
    node.tunnelRequests.length = 0;
    await wd()
      .post(`/wd/hub/session/${id}/element/${element}/click`)
      .set('Authorization', BASIC)
      .send({})
      .expect(200);
    // The tap went down as the Hub's own pointer actions; Appium never saw the virtual id.
    const tap = node.tunnelRequests.find((r) => /\/actions$/.test(r.path) && r.method === 'POST')!;
    expect(tap.evidence).to.equal(false);
    expect(JSON.parse(tap.body!).actions[0].actions[0]).to.include({ x: 550, y: 1025 });
    expect(node.tunnelRequests.some((r) => r.path.includes(element))).to.equal(false);

    await until(async () => (await db.healingEvent.count()) === 1, 'the heal');
    const [heal] = await db.healingEvent.findMany();
    expect(heal).to.include({
      tier: 'OCR',
      healedStrategy: 'xenon:visual',
      healedSelector: 'ocr:text="Play"',
      strategy: 'xpath',
    });
    const [delivery]: any[] = await db.$queryRawUnsafe(
      `SELECT payload FROM webhook_deliveries WHERE event = 'healing_event'`,
    );
    expect(delivery.payload).to.include({ tier: 'OCR', healedStrategy: 'xenon:visual' });
    // A place on the screen is never offered as a locator to paste into the test.
    const [hot] = await health.selectorHealth('org_default', {});
    expect(hot).to.include({
      selector: '//*[@text="Play"]',
      topTier: 'OCR',
      suggestedRewrite: null,
    });
    const key = { appId: 'com.app', strategy: 'xpath', selector: '//*[@text="Play"]' };
    expect((await health.detail('org_default', key, {}))!.suggestions).to.deep.equal([]);
    // Nothing went to an AI provider, so nothing was audited as one.
    expect(aiAudits).to.have.length(0);
    await quit(id).expect(200);
    const rows = await db.sessionCommand.findMany({ orderBy: { seq: 'asc' } });
    const healRow = rows.find((r: any) => r.kind === 'heal');
    expect(healRow.message).to.match(/^OCR, confidence 0\.95/);
  });

  it('heals by Visual AI with the organisation provider, audited, and sends nothing when the session withholds', async () => {
    const asked: string[] = [];
    const vision: VisionAi = {
      model: 'test-model',
      provider: 'anthropic',
      async locate(_png, description) {
        asked.push(description);
        return { x: 540, y: 1200 };
      },
      describe: async () => '',
      check: async () => ({ result: true, reason: '' }),
    };
    await start(true, {
      ocr: noOcr,
      resolver: fixedAi(provider()),
      audit: aiAudit,
      visionAi: () => vision,
    });
    release = 'canvas';
    const withheld = await newSession({ 'xenon:aiVision': false });
    await find(withheld, 'accessibility id', 'Settings').expect(404);
    expect(asked).to.have.length(0);
    expect(aiAudits).to.have.length(0);
    await quit(withheld);

    const id = await newSession();
    const healed = await find(id, 'accessibility id', 'Settings').expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('Visual AI');
    expect(healed.body.value[W3C]).to.match(/^omni_heal_ai_/);
    expect(asked).to.deep.equal(['the element with text "Settings"']);
    expect(aiAudits).to.have.length(1);
    expect(aiAudits[0].detail).to.deep.include({ kind: 'heal', provider: 'anthropic' });
    await until(async () => (await db.healingEvent.count()) === 1, 'the heal');
    expect((await db.healingEvent.findFirst()).tier).to.equal('Visual AI');
    const summary = await health.summary('org_default', { windowDays: 7 });
    expect(summary.trend.reduce((n: number, d: any) => n + d.aiHeals, 0)).to.equal(1);
    await quit(id);
  });

  it('asks the LLM only for a session that names tier 5 and an organisation that sends page source', async () => {
    const questions: LlmQuestion[] = [];
    const llm = async (_t: unknown, q: LlmQuestion) => {
      questions.push(q);
      return { xpath: '//android.view.SurfaceView', reason: 'the game' };
    };
    let ai = provider({ sendPageSource: false });
    await start(true, {
      resolver: { resolve: async () => ({ ai }) },
      audit: aiAudit,
      llm,
    });
    release = 'canvas';
    const tier5 = { 'xe:options': { healingTiers: [5] } };
    // The organisation keeps its pages: nothing is fetched or sent.
    let id = await newSession(tier5);
    node.tunnelRequests.length = 0;
    await find(id, 'id', 'com.app:id/start').expect(404);
    expect(own()).to.have.length(0);
    await quit(id);
    // The organisation sends them, but this session does not ask for tier 5.
    ai = provider({ sendPageSource: true, sendScreenshots: false });
    id = await newSession();
    await find(id, 'id', 'com.app:id/start').expect(404);
    expect(questions).to.have.length(0);
    await quit(id);

    id = await newSession(tier5);
    node.tunnelRequests.length = 0;
    // The locator names its class: the LLM's element must be one (ADR-0047).
    const startButton = '//android.view.SurfaceView[@resource-id="com.app:id/start"]';
    const healed = await find(id, 'xpath', startButton).expect(200);
    expect(healed.headers['x-xenon-healed']).to.equal('LLM');
    expect(healed.body.value[W3C]).to.equal('el-canvas');
    expect(questions).to.have.length(1);
    expect(questions[0].source).to.contain('com.app:id/canvas');
    expect(questions[0].source).to.not.contain('typed-secret');
    // This organisation sends no screenshots: none was taken or sent.
    expect(questions[0].png).to.equal(undefined);
    // Verified through Appium before it answered: one element of the locator's class, by the
    // Hub's own requests.
    expect(hubCalls()).to.deep.equal([
      'GET /source',
      'POST /elements',
      'GET /element/el-canvas/attribute/class',
    ]);
    const check = own().find((r) => /\/elements$/.test(r.path))!;
    expect(JSON.parse(check.body!)).to.deep.equal({
      using: 'xpath',
      value: '//android.view.SurfaceView',
    });
    expect(aiAudits.map((a) => a.detail.kind)).to.deep.equal(['heal_llm']);
    await until(async () => (await db.healingEvent.count()) === 1, 'the heal');
    expect(await db.healingEvent.findFirst()).to.include({
      tier: 'LLM',
      healedStrategy: 'xpath',
      healedSelector: '//android.view.SurfaceView',
    });
    await quit(id);
  });

  it('a selector marked fixed is resolved by three clean builds, and reopened by a heal', async () => {
    await start(false);
    const key = { appId: 'com.app', strategy: 'id', selector: LOGIN_ID };
    const heal = (sessionId: string) =>
      health.recordHeal({
        ...key,
        orgId: 'org_default',
        sessionId,
        commandId: null,
        platform: 'android',
        deviceUdid: 'pixel',
        command: 'findElement',
        healedStrategy: 'xpath',
        healedSelector: '//x',
        confidence: 0.9,
        durationMs: 120,
      });
    const other: Principal = { ...BOOTSTRAP_PRINCIPAL, orgId: 'org_other', platformAdmin: false };
    await db.organization.upsert({
      where: { id: 'org_other' },
      create: { id: 'org_other', name: 'Other', slug: 'other' },
      update: {},
    });

    await heal('s1');
    // Another organisation knows nothing of it.
    let refused: any = await health.act(other, key, 'mark_fixed', null).catch((e) => e);
    expect(refused.status).to.equal(404);
    expect(await health.detail('org_other', key, {})).to.equal(null);

    let state = await health.act(BOOTSTRAP_PRINCIPAL, key, 'mark_fixed', 'renamed in the app');
    expect(state).to.include({ status: 'pending', cleanBuilds: 0 });
    refused = await health.act(BOOTSTRAP_PRINCIPAL, key, 'mark_fixed', null).catch((e) => e);
    expect(refused).to.include({ status: 409, currentStatus: 'pending' });
    expect(audited.map((e) => [e.action, e.outcome])).to.deep.equal([
      ['selector.mark_fixed', 'failure'],
      ['selector.mark_fixed', 'success'],
      ['selector.mark_fixed', 'failure'],
    ]);

    for (const build of ['b1', 'b1', 'b2']) await health.recordCleanFind('org_default', key, build);
    expect((await health.detail('org_default', key, {}))!.state).to.include({
      status: 'pending',
      cleanBuilds: 2,
    });
    await health.recordCleanFind('org_default', key, 'b3');
    state = (await health.detail('org_default', key, {}))!.state;
    expect(state).to.include({ status: 'resolved', cleanBuilds: 3 });

    await heal('s2');
    const detail = (await health.detail('org_default', key, {}))!;
    expect(detail.state).to.include({ status: 'active', brokeAgain: 1, fixedAt: null });
    expect(detail.activity.map((a: any) => a.action)).to.deep.equal([
      'broke_again',
      'verified',
      'marked_fixed',
    ]);
    expect(detail.heals).to.equal(2);

    state = await health.act(BOOTSTRAP_PRINCIPAL, key, 'mute', 'flaky on purpose');
    expect(state).to.include({ status: 'muted', muteReason: 'flaky on purpose' });
    const list = await health.selectors('org_default', { tab: 'muted' });
    expect(list.counts).to.deep.equal({ fix: 0, verifying: 0, fixed: 0, muted: 1 });
    expect(list.items[0]).to.include({ selector: LOGIN_ID, heals: 2 });
    state = await health.act(BOOTSTRAP_PRINCIPAL, key, 'unmute', null);
    expect(state!.status).to.equal('active');
    expect((await health.selectors('org_default', { tab: 'fix' })).total).to.equal(1);
  });

  it("serves the plugin's routes: events, selector health, summary, list, detail, fingerprint, state", async () => {
    await start(false);
    const key = { appId: 'com.app', strategy: 'id', selector: LOGIN_ID };
    await health.saveFingerprint('org_default', 'android', key, {
      nodeName: 'android.widget.Button',
      attributes: { 'resource-id': LOGIN_ID, text: 'Sign in', x: 1, y: 2, width: 3, height: 4 },
    });
    await health.recordHeal({
      ...key,
      orgId: 'org_default',
      sessionId: 's1',
      commandId: 'c1',
      platform: 'android',
      deviceUdid: 'pixel',
      command: 'findElement',
      healedStrategy: 'xpath',
      healedSelector: '//android.widget.Button[@text="Sign in"]',
      confidence: 0.8,
      durationMs: 250,
    });
    const app = express();
    app.use(express.json());
    let principal: Principal = BOOTSTRAP_PRINCIPAL;
    app.use((req: any, _res, next) => {
      req.principal = principal;
      next();
    });
    app.use('/healing', makeHealingRouter(health));
    const api = request(app);

    const events = (await api.get('/healing/events?sessionId=s1').expect(200)).body;
    expect(events.todayCount).to.equal(1);
    expect(events.events[0]).to.include({
      sessionId: 's1',
      originalSelector: LOGIN_ID,
      healedSelector: '//android.widget.Button[@text="Sign in"]',
      tier: 'Fuzzy XML',
      isSuccess: true,
    });
    const [hot] = (await api.get('/healing/selector-health?appId=com.app').expect(200)).body;
    expect(hot).to.include({
      selector: LOGIN_ID,
      strategy: 'id',
      healCount: 1,
      topTier: 'Fuzzy XML',
    });
    expect(hot.state).to.equal(null);
    expect(hot.etalonAge).to.be.a('number');
    const summary = (await api.get('/healing/summary?windowDays=7').expect(200)).body;
    expect(summary.current).to.include({ totalHeals: 1, distinctSelectors: 1, timeSpentMs: 250 });
    expect(summary.current.byTier).to.deep.equal({ 'Fuzzy XML': 1 });
    const list = (await api.get('/healing/selectors').expect(200)).body;
    expect(list).to.include({ tab: 'fix', total: 1, canAct: true });
    const q = `strategy=id&selector=${encodeURIComponent(LOGIN_ID)}&appId=com.app`;
    const detail = (await api.get(`/healing/selectors/detail?${q}`).expect(200)).body;
    expect(detail.suggestions[0]).to.include({ count: 1, share: 1 });
    await api.get('/healing/selectors/detail?strategy=id&selector=nope').expect(404);
    const fp = (await api.get(`/healing/fingerprint?${q}`).expect(200)).body;
    // What was learnt is named, never shown.
    expect(fp.identityAttributes).to.have.members(['resource-id', 'text']);
    expect(JSON.stringify(fp)).to.not.contain('Sign in');

    const body = { original_strategy: 'id', original_selector: LOGIN_ID, appId: 'com.app' };
    await api
      .post('/healing/selector/state')
      .send({ ...body, action: 'explode' })
      .expect(400);
    const marked = (
      await api
        .post('/healing/selector/state')
        .send({ ...body, action: 'mark_fixed' })
        .expect(200)
    ).body;
    expect(marked.state.status).to.equal('pending');
    const conflict = (
      await api
        .post('/healing/selector/state')
        .send({ ...body, action: 'unmute' })
        .expect(409)
    ).body;
    expect(conflict).to.include({ error: 'invalid_transition', currentStatus: 'pending' });

    principal = {
      ...BOOTSTRAP_PRINCIPAL,
      role: 'viewer',
      platformAdmin: false,
      scopes: 'all',
      actor: { type: 'user', id: 'v' },
    };
    expect((await api.get('/healing/selectors?tab=verifying').expect(200)).body).to.include({
      total: 1,
      canAct: false,
    });
    await api
      .post('/healing/selector/state')
      .send({ ...body, action: 'mute' })
      .expect(403);
  });
});
