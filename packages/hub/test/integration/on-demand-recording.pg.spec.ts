/**
 * Recording started and stopped mid-session (docs/adr/0048), through a fake Node that lists
 * `recording.start` / `recording.stop`: the route's service, the `xenon: startRecording` scripts
 * on /wd/hub, who may, the lease, the Node's support, the audit trail and the timeline. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { ManualSessions } from '../../src/session/manualSessions';
import {
  MAX_TAKES,
  MIN_START_INTERVAL_MS,
  RecordingControl,
  RecordingControlError,
} from '../../src/recordings/RecordingControl';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { makeMcpTools } from '../../src/mcp/tools';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'on-demand-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const ORG = 'org_default';
const RECORDING = ['recording.start', 'recording.stop'];
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const LIMITS = { maxSize: 1280, maxBytes: 1 << 30, maxSeconds: 3600, bitRate: 2_000_000 };
const user = (id: string, role: Principal['role'] = 'engineer'): Principal => ({
  orgId: ORG,
  actor: { type: 'user', id },
  role,
  platformAdmin: false,
  scopes: 'all',
  via: 'cookie',
});

(TEST_DATABASE_URL ? describe : describe.skip)('on-demand recording (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let node: FakeNode;
  let control: RecordingControl;
  let timeline: CommandTimeline;
  let limits: typeof LIMITS | null;
  /** The control's clock when a test sets it; the real one otherwise. */
  let clock: number | null;
  const audited: any[] = [];

  async function start(supported: string[]) {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    timeline = new CommandTimeline(db);
    const history = new SessionHistory(db);
    const leases = new LeaseService(db);
    const sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      gateway,
      history,
    });
    control = new RecordingControl({
      db,
      sessions,
      leases,
      gateway,
      limits: () => limits,
      now: () => clock ?? Date.now(),
      audit: { record: async (e: any) => void audited.push(e) },
      manual: new ManualSessions(db),
    });
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline,
      history,
      recording: control,
      startTimeoutMs: 3_000,
    });
    control.note = (orgId, sessionId, name, detail) =>
      automation.noteForSession(orgId, sessionId, name, detail);
    automation.attach(server);
    app.use(
      '/wd/hub',
      makeWebDriverRouter(
        automation,
        new PrincipalResolver({ bootstrapKey: API_KEY, devMode: false }),
      ),
    );
    // The v1 routes, as the user the test names (`x-test-user`), else the bootstrap principal.
    app.use(
      '/v1/sessions',
      express.json(),
      (req, _res, next) => {
        const id = req.header('x-test-user');
        req.principal = id ? user(id) : BOOTSTRAP_PRINCIPAL;
        next();
      },
      makeV1SessionRouter(sessions, undefined, undefined, timeline, { recordingControl: control }),
    );
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands: supported });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', capabilities: ['automation.start'] }] as any);
    await stored;
  }

  const wd = () => request(server);
  /** An Appium session, and its lab session id. */
  const open = async () => {
    const res = await wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send({ capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } })
      .expect(200);
    return {
      appiumId: res.body.value.sessionId as string,
      sessionId: res.headers['x-xenon-session-id'] as string,
    };
  };
  const script = (appiumId: string, name: string) =>
    wd()
      .post(`/wd/hub/session/${appiumId}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script: name, args: [] });
  /** Make `id` the creator of the session, as if they had started it. */
  const ownedBy = (sessionId: string, id: string) =>
    db.sessionRequest.update({
      where: { id: sessionId },
      data: { createdByType: 'user', createdById: id },
    });
  const refusal = async (run: Promise<unknown>) => {
    try {
      await run;
    } catch (err) {
      expect(err).to.be.instanceOf(RecordingControlError);
      return err as RecordingControlError;
    }
    throw new Error('expected a refusal');
  };

  before(() => {
    testDb = createTestDb('on_demand_recording_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    audited.length = 0;
    limits = LIMITS;
    clock = null;
    for (const table of [
      'sessionCommand',
      'session',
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

  it("starts and stops the creator's recording under the session's lease, once each", async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { sessionId } = await open();
    await ownedBy(sessionId, 'u-me');
    const me = { principal: user('u-me') };
    expect(await control.start(me, sessionId, 'api')).to.deep.equal({
      sessionId,
      state: 'started',
    });
    // Starting again changes nothing on the Node.
    expect((await control.start(me, sessionId, 'api')).state).to.equal('already_recording');
    expect((await control.stop(me, sessionId, 'api')).state).to.equal('stopped');
    expect((await control.stop(me, sessionId, 'api')).state).to.equal('not_recording');

    const [first] = node.recordingCommands;
    const lease = await db.deviceLease.findFirst({ where: { ownerId: sessionId } });
    expect(first).to.deep.include({ command_type: 'recording.start', device_udid: 'pixel' });
    expect(first!.fencing_token).to.equal(String(lease.fencingToken));
    expect(first!.params).to.deep.equal({
      lease_id: lease.id,
      owner_id: sessionId,
      recording: { max_size: 1280, max_bytes: 1 << 30, max_seconds: 3600, bit_rate: 2_000_000 },
    });
    expect(node.recordingCommands.at(-1)!.params).to.deep.equal({ lease_id: lease.id });
    // A recorded session from now: the dashboard's player and filter see it.
    expect((await db.session.findUnique({ where: { id: sessionId } })).videoRecordingEnabled).to.be
      .true;
    expect((await db.sessionRequest.findUnique({ where: { id: sessionId } })).recording).to.equal(
      'on',
    );
    expect(audited.map((a) => [a.action, a.outcome, a.detail.state, a.actor.id])).to.deep.equal([
      ['session.recording_start', 'success', 'started', 'u-me'],
      ['session.recording_start', 'success', 'already_recording', 'u-me'],
      ['session.recording_stop', 'success', 'stopped', 'u-me'],
      ['session.recording_stop', 'success', 'not_recording', 'u-me'],
    ]);
    // Each on the Appium session's own timeline.
    await timeline.flush();
    const notes = (await timeline.list(ORG, sessionId))!.items.filter((e) => e.kind === 'note');
    expect(notes.map((n) => [n.name, n.detail])).to.deep.equal([
      ['recording start', 'started (api)'],
      ['recording start', 'already recording (api)'],
      ['recording stop', 'stopped (api)'],
      ['recording stop', 'not recording (api)'],
    ]);
  });

  it('refuses a colleague, a viewer, another organisation and a session that holds no device', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { appiumId, sessionId } = await open();
    await ownedBy(sessionId, 'u-me');
    const colleague = await refusal(
      control.start({ principal: user('u-other') }, sessionId, 'api'),
    );
    expect([colleague.status, colleague.code]).to.deep.equal([403, 'forbidden']);
    const viewer = await refusal(
      control.start(
        { principal: { ...user('u-me', 'viewer'), scopes: ['artifacts:read'] } },
        sessionId,
        'api',
      ),
    );
    expect(viewer.status).to.equal(403);
    const outsider = await refusal(
      control.start({ principal: { ...user('u-me'), orgId: 'org_else' } }, sessionId, 'api'),
    );
    expect(outsider.status).to.equal(404);
    // An admin acts on others' sessions, as for input.
    expect(
      (await control.start({ principal: user('u-admin', 'org_admin') }, sessionId, 'api')).state,
    ).to.equal('started');

    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC).expect(200);
    const ended = await refusal(control.start({ principal: user('u-me') }, sessionId, 'api'));
    expect([ended.status, ended.code]).to.deep.equal([409, 'lease_not_held']);
    // Its end stopped the recording: a stop has nothing to do.
    expect((await control.stop({ principal: user('u-me') }, sessionId, 'api')).state).to.equal(
      'not_recording',
    );
    expect(node.recording.has('pixel')).to.equal(false);
  });

  it('answers 409 unsupported for a Node without the commands, and 501 without storage', async () => {
    await start(COMMANDS);
    const { sessionId } = await open();
    const me = { principal: BOOTSTRAP_PRINCIPAL };
    const unsupported = await refusal(control.start(me, sessionId, 'api'));
    expect([unsupported.status, unsupported.code]).to.deep.equal([409, 'unsupported']);
    limits = null;
    const storage = await refusal(control.start(me, sessionId, 'api'));
    expect([storage.status, storage.code]).to.deep.equal([501, 'storage_not_configured']);
    expect(node.recordingCommands).to.have.length(0);
    expect(audited.map((a) => [a.action, a.outcome])).to.deep.equal([
      ['session.recording_start', 'failure'],
      ['session.recording_start', 'failure'],
    ]);
    expect((await db.session.findUnique({ where: { id: sessionId } })).videoRecordingEnabled).to.be
      .false;
  });

  it('passes on what the Node refuses: a device it cannot record', async () => {
    await start([...COMMANDS, ...RECORDING]);
    node.recordingBehaviour = 'unsupported';
    const { sessionId } = await open();
    const refused = await refusal(
      control.start({ principal: BOOTSTRAP_PRINCIPAL }, sessionId, 'api'),
    );
    expect([refused.status, refused.code]).to.deep.equal([409, 'unsupported']);
  });

  it('runs xenon: startRecording and xenon: stopRecording from a test, on its timeline', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { appiumId, sessionId } = await open();
    const started = await script(appiumId, 'xenon: startRecording').expect(200);
    expect(started.body.value).to.deep.equal({ sessionId, state: 'started' });
    expect(started.headers['x-xenon-command-id']).to.be.a('string');
    const again = await script(appiumId, 'xe:startRecording').expect(200);
    expect(again.body.value.state).to.equal('already_recording');
    expect((await script(appiumId, 'xenon: stopRecording').expect(200)).body.value.state).to.equal(
      'stopped',
    );
    expect(audited.map((a) => [a.action, a.detail.via])).to.deep.equal([
      ['session.recording_start', 'webdriver'],
      ['session.recording_start', 'webdriver'],
      ['session.recording_stop', 'webdriver'],
    ]);
    await timeline.flush();
    const notes = (await timeline.list(ORG, sessionId))!.items.filter((e) => e.kind === 'note');
    expect(notes.map((n) => [n.status, n.error])).to.deep.equal([
      [null, null],
      [null, null],
      [null, null],
    ]);
    // One entry each, written by the script with the command's correlation, never twice.
    expect(notes.map((n) => [n.name, n.detail])).to.deep.equal([
      ['recording start', 'started'],
      ['recording start', 'already recording'],
      ['recording stop', 'stopped'],
    ]);
    // Nothing reached Appium.
    expect(node.tunnelRequests.map((r) => `${r.method} ${r.path}`)).to.deep.equal([
      'POST /session',
    ]);
    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC);
  });

  it('serves POST .../recording/start|stop for the creator only', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { sessionId } = await open();
    await ownedBy(sessionId, 'u-me');
    const post = (what: string, who: string) =>
      request(server).post(`/v1/sessions/${sessionId}/recording/${what}`).set('x-test-user', who);
    expect((await post('start', 'u-other').expect(403)).body.error).to.equal('forbidden');
    expect((await post('start', 'u-me').expect(200)).body).to.deep.equal({
      sessionId,
      state: 'started',
    });
    expect((await post('stop', 'u-me').expect(200)).body.state).to.equal('stopped');
    const unknown = await request(server)
      .post('/v1/sessions/no-such-session/recording/start')
      .set('x-test-user', 'u-me')
      .expect(404);
    expect(unknown.body.error).to.equal('unknown_session');
    expect(audited.map((a) => [a.action, a.detail.via])).to.deep.equal([
      ['session.recording_start', 'api'],
      ['session.recording_stop', 'api'],
    ]);
  });

  it("records an agent's session through the MCP tools, as the plugin's tools answer", async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { sessionId } = await open();
    const tools = makeMcpTools({
      db,
      sdkLeases: {} as any,
      tokens: {} as any,
      recording: control,
      bootstrapKeySet: true,
      hubVersion: 'test',
    });
    const caller = { principal: BOOTSTRAP_PRINCIPAL, origin: 'http://hub.test' };
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const started: any = await tool('xenon_start_recording').run({ udids: ['pixel'] }, caller);
    expect(started).to.deep.equal({
      groupId: sessionId,
      sessions: [{ udid: 'pixel', sessionId, state: 'started' }],
    });
    expect(node.recording.get('pixel')).to.be.a('string');
    const stopped: any = await tool('xenon_stop_recording').run(
      { groupId: started.groupId },
      caller,
    );
    expect(stopped.proofBundleUrl).to.equal(
      `http://hub.test/xenon/api/v1/sessions/${sessionId}/proof-bundle`,
    );
    expect(stopped.sessions[0].state).to.equal('stopped');
    expect(node.recording.has('pixel')).to.equal(false);
    expect(audited.map((a) => [a.action, a.detail.via])).to.deep.equal([
      ['session.recording_start', 'mcp'],
      ['session.recording_stop', 'mcp'],
    ]);
  });

  it('keeps the recording limits per session: each take gets what is left, then none', async () => {
    await start([...COMMANDS, ...RECORDING]);
    limits = { ...LIMITS, maxSeconds: 10 };
    clock = Date.now();
    const { sessionId } = await open();
    const me = { principal: BOOTSTRAP_PRINCIPAL };
    const asked = () => (node.recordingCommands.at(-1)!.params as any).recording;
    await control.start(me, sessionId, 'api');
    expect(asked().max_seconds).to.equal(10);
    clock += 6_000;
    await control.stop(me, sessionId, 'api');
    clock += 6_000;
    await control.start(me, sessionId, 'api');
    expect(asked().max_seconds).to.equal(4);
    // The Node stops this take at its 4 s; whatever the Hub's clock says, 4 s are counted.
    clock += 9_000;
    await control.stop(me, sessionId, 'api');
    clock += 6_000;
    const spent = await refusal(control.start(me, sessionId, 'api'));
    expect([spent.status, spent.code]).to.deep.equal([409, 'recording_limit_reached']);
  });

  it('counts stored video against the size limit, and asks the Node for what is left', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { sessionId } = await open();
    const device = await db.device.findFirst({ where: { udid: 'pixel' } });
    const video = (id: string, bytes: number) =>
      db.artifact.create({
        data: {
          id,
          organizationId: ORG,
          kind: 'video',
          objectKey: `orgs/${ORG}/artifacts/${id}`,
          contentType: 'video/mp4',
          sizeBytes: BigInt(bytes),
          sha256: 'ab'.repeat(32),
          name: `${id}.mp4`,
          sessionId,
          deviceId: device.id,
          status: 'AVAILABLE',
          createdByType: 'node',
          createdById: 'n',
        },
      });
    await video('take-1', 100 * 1024 * 1024);
    const me = { principal: BOOTSTRAP_PRINCIPAL };
    await control.start(me, sessionId, 'api');
    expect((node.recordingCommands.at(-1)!.params as any).recording.max_bytes).to.equal(
      LIMITS.maxBytes - 100 * 1024 * 1024,
    );
    await control.stop(me, sessionId, 'api');
    await video('take-2', LIMITS.maxBytes - 100 * 1024 * 1024);
    clock = Date.now() + 10_000;
    const full = await refusal(control.start(me, sessionId, 'api'));
    expect(full.code).to.equal('recording_limit_reached');
  });

  it('starts a session at most once every 5 s, and in at most 20 takes', async () => {
    await start([...COMMANDS, ...RECORDING]);
    clock = Date.now();
    const { sessionId } = await open();
    const me = { principal: BOOTSTRAP_PRINCIPAL };
    await control.start(me, sessionId, 'api');
    await control.stop(me, sessionId, 'api');
    const soon = await refusal(control.start(me, sessionId, 'api'));
    expect([soon.status, soon.code]).to.deep.equal([429, 'too_soon']);
    for (let take = 2; take <= MAX_TAKES; take++) {
      clock += MIN_START_INTERVAL_MS;
      expect((await control.start(me, sessionId, 'api')).state).to.equal('started');
      await control.stop(me, sessionId, 'api');
    }
    clock += MIN_START_INTERVAL_MS;
    const many = await refusal(control.start(me, sessionId, 'api'));
    expect([many.status, many.code]).to.deep.equal([409, 'too_many_takes']);
    expect(
      node.recordingCommands.filter((c) => c.command_type === 'recording.start'),
    ).to.have.length(MAX_TAKES);
  });

  it('needs devices:control for the script too, and names the real caller in the audit', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { appiumId, sessionId } = await open();
    const body = JSON.stringify({ script: 'xenon: startRecording', args: [] });
    // The session's own creator, with a key that may run sessions but not control devices.
    const narrow = { ...BOOTSTRAP_PRINCIPAL, platformAdmin: false, scopes: ['sessions:create'] };
    const refused = await automation.command(
      narrow as any,
      'POST',
      appiumId,
      '/execute/sync',
      body,
    );
    expect(refused.status).to.equal(400);
    expect(JSON.parse(refused.body).value.message).to.contain('devices:control');
    expect(node.recordingCommands).to.have.length(0);
    await timeline.flush();
    const note = (await timeline.list(ORG, sessionId))!.items.find((e) => e.kind === 'note');
    expect(note).to.include({ name: 'recording start', status: 400, error: 'invalid argument' });
    expect(note!.message).to.contain('devices:control');

    // An organisation admin acting on someone else's session is the one audited.
    await ownedBy(sessionId, 'u-me');
    const admin = user('u-admin', 'org_admin');
    const started = await automation.command(admin, 'POST', appiumId, '/execute/sync', body);
    expect(started.status, started.body).to.equal(200);
    expect(audited.at(-1)).to.deep.include({ action: 'session.recording_start' });
    expect(audited.at(-1).actor).to.deep.include({ type: 'user', id: 'u-admin' });
  });

  it('fails the script, with the reason, when the Node cannot record', async () => {
    await start(COMMANDS);
    const { appiumId, sessionId } = await open();
    const res = await script(appiumId, 'xenon: startRecording').expect(500);
    expect(res.body.value.error).to.equal('unsupported operation');
    expect(res.body.value.message).to.contain('unsupported');
    await timeline.flush();
    const note = (await timeline.list(ORG, sessionId))!.items.find((e) => e.kind === 'note');
    // The entry carries what the test was answered.
    expect(note).to.include({
      name: 'recording start',
      status: 500,
      error: 'unsupported operation',
    });
    expect(note!.message).to.match(/^unsupported: /);
    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC);
  });

  /** The session made u-me's manual one, as the dashboard's take control leaves it. */
  const manualOf = async (sessionId: string) => {
    await ownedBy(sessionId, 'u-me');
    await db.$executeRawUnsafe(`UPDATE "Session" SET origin = 'manual' WHERE id = $1`, sessionId);
  };
  const keptOf = async (id: string) =>
    ((await db.$queryRawUnsafe(`SELECT kept_reason FROM "Session" WHERE id = $1`, id)) as any[])[0]
      .kept_reason;

  it('a recording start by the creator keeps the session before the Node is asked, even when the capture fails', async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { appiumId, sessionId } = await open();
    await manualOf(sessionId);
    node.recordingBehaviour = 'unsupported';
    const error = await refusal(control.start({ principal: user('u-me') }, sessionId, 'api'));
    expect(error.code).to.equal('unsupported');
    expect(node.recordingCommands).to.have.length(1);
    expect(await keptOf(sessionId)).to.equal('recording');
    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC);
  });

  it('a recording start the Hub refuses before asking the Node keeps nothing', async () => {
    await start(COMMANDS);
    const { appiumId, sessionId } = await open();
    await manualOf(sessionId);
    const error = await refusal(control.start({ principal: user('u-me') }, sessionId, 'api'));
    expect(error.code).to.equal('unsupported');
    expect(node.recordingCommands).to.have.length(0);
    expect(await keptOf(sessionId)).to.equal(null);
    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC);
  });

  it("an admin's recording start on someone's unkept session is 409 manual_not_kept, sends nothing and keeps nothing; stop is unchanged", async () => {
    await start([...COMMANDS, ...RECORDING]);
    const { appiumId, sessionId } = await open();
    await manualOf(sessionId);
    const res = await request(server)
      .post(`/v1/sessions/${sessionId}/recording/start`)
      .set('x-test-user', 'u-admin');
    // The route's principal is an engineer; an org admin goes through the service.
    expect(res.status).to.equal(403);
    const admin = { principal: user('u-admin', 'org_admin') };
    const error = await refusal(control.start(admin, sessionId, 'api'));
    expect([error.status, error.code, error.message]).to.deep.equal([
      409,
      'manual_not_kept',
      'the tester has not kept this session',
    ]);
    expect(node.recordingCommands).to.have.length(0);
    expect(await keptOf(sessionId)).to.equal(null);
    expect(await control.stop(admin, sessionId, 'api')).to.deep.include({ state: 'not_recording' });
    expect(await keptOf(sessionId)).to.equal(null);
    await wd().delete(`/wd/hub/session/${appiumId}`).set('Authorization', BASIC);
  });
});
