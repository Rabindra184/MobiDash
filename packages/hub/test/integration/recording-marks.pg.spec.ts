/**
 * Marks, bookmarks and proof bundles of recordings (docs/adr/0037), through /wd/hub and a fake
 * Node: `xenon: bookmark`, the recording as one timeline, who may remove what, and what a bundle
 * holds. Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { PassThrough, Readable } from 'stream';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { ManualSessions } from '../../src/session/manualSessions';
import { mediaStartOf } from '../../src/artifacts/ArtifactService';
import { writeZip } from '../../src/artifacts/zipStream';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import {
  MAX_BOOKMARKS_PER_SESSION,
  RecordingMarks,
  validMark,
} from '../../src/recordings/RecordingMarks';
import { ProofBundleService, placeIn } from '../../src/recordings/ProofBundleService';
import { FakeNode } from '../support/FakeNode';
import { unzip } from '../support/unzip';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'marks-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const ORG = 'org_default';
const ME = { type: 'user', id: 'u-me' };
const OTHER = { type: 'user', id: 'u-other' };
const person = (id: string, role: Principal['role'] = 'engineer'): Principal => ({
  orgId: ORG,
  actor: { type: 'user', id },
  role,
  platformAdmin: false,
  scopes: 'all',
  via: 'cookie',
});
const rect = (at: unknown) => ({
  at,
  shape: 'rect',
  geometry: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
  color: '#FF3333',
});

describe('recording marks: shapes and time base', () => {
  it('takes only known shapes, #RRGGBB, coordinates from 0 to 1 and bounded points', () => {
    expect(validMark(rect(0))).to.deep.include({ shape: 'rect', color: '#ff3333' });
    expect(() => validMark({ ...rect(0), shape: 'star' })).to.throw('shape');
    expect(() => validMark({ ...rect(0), color: 'red' })).to.throw('color');
    expect(() => validMark({ ...rect(0), geometry: { x: 1.5, y: 0, w: 0, h: 0 } })).to.throw(
      'x and y',
    );
    expect(() => validMark({ ...rect(0), geometry: { x: NaN, y: 0, w: 0, h: 0 } })).to.throw();
    expect(() =>
      validMark({
        ...rect(0),
        shape: 'freehand',
        geometry: { x: 0, y: 0, w: 1, h: 1, points: [[0, 0]] },
      }),
    ).to.throw('points');
    const text = validMark({
      at: 0,
      shape: 'text',
      geometry: { x: 0.5, y: 0.5 },
      color: '#000000',
      text: 'tap\nhere',
    });
    expect(text.text).to.equal('tap here');
    expect(() =>
      validMark({ at: 0, shape: 'text', geometry: { x: 0.5, y: 0.5 }, color: '#000000' }),
    ).to.throw('text');
  });

  it("puts a video's first frame on the Hub's clock, and refuses times that cannot be right", () => {
    const now = 1_800_000_000_000;
    // The Node's clock is 5 s behind: its first frame 60 s before it sent is 60 s before now.
    expect(
      mediaStartOf({ media_started_at: now - 65_000, sent_at: now - 5_000 }, now)!.getTime(),
    ).to.equal(now - 60_000);
    expect(mediaStartOf({ media_started_at: now }, now)).to.equal(null);
    expect(mediaStartOf({ media_started_at: now + 10, sent_at: now }, now)).to.equal(null);
    expect(mediaStartOf({ media_started_at: now - 3 * 86_400_000, sent_at: now }, now)).to.equal(
      null,
    );
  });

  it('places a moment in the part that shows it', () => {
    const parts: any[] = [
      { startedAt: '2026-01-01T00:00:00.000Z' },
      { startedAt: '2026-01-01T00:01:00.000Z' },
    ];
    expect(placeIn(parts, '2026-01-01T00:00:30.000Z')).to.deep.equal({ part: 1, offsetMs: 30_000 });
    expect(placeIn(parts, '2026-01-01T00:01:05.000Z')).to.deep.equal({ part: 2, offsetMs: 5_000 });
    expect(placeIn(parts, '2025-12-31T23:59:59.000Z')).to.equal(null);
  });

  it('breaks the download when a stored file fails mid-archive, never a ZIP that looks whole', async () => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c) => chunks.push(c));
    const failing = new Readable({
      read() {
        this.destroy(new Error('connection reset'));
      },
    });
    const closed = once(out, 'close');
    await writeZip(out, [
      { name: 'manifest.json', text: '{}' },
      { name: 'video.mp4', open: async () => failing, store: true },
    ]);
    await closed;
    expect(out.destroyed).to.equal(true);
  });
});

(TEST_DATABASE_URL ? describe : describe.skip)('recording marks (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let node: FakeNode;
  let marks: RecordingMarks;
  let timeline: CommandTimeline;
  const audited: any[] = [];

  async function start() {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    timeline = new CommandTimeline(db);
    const audit = { record: async (e: any) => void audited.push(e) };
    marks = new RecordingMarks({ db, audit, manual: new ManualSessions(db, audit) });
    const history = new SessionHistory(db);
    automation = new AutomationService({
      db,
      gateway,
      sessions: new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        gateway,
        history,
      }),
      timeline,
      history,
      marks,
      startTimeoutMs: 3_000,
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
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands: COMMANDS });
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid: 'pixel', capabilities: ['automation.start'] }] as any);
    await stored;
  }

  const wd = () => request(server);
  const open = async () =>
    (
      await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({ capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } })
        .expect(200)
    ).body.value.sessionId as string;
  const newest = async () =>
    (await db.session.findFirst({ orderBy: { startTime: 'desc' }, select: { id: true } }))
      .id as string;

  before(() => {
    testDb = createTestDb('recording_marks_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    audited.length = 0;
    for (const table of [
      'recordingMark',
      'recordingBookmark',
      'artifact',
      'sessionCommand',
      'session',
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

  it("keeps a test's xenon: bookmark at the Hub's time, and names it on the timeline", async () => {
    const id = await open();
    const sid = await newest();
    const before = Date.now();
    const res = await wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({
        script: 'xenon: bookmark',
        args: [{ label: 'checkout\nopened', note: 'cart has 2' }],
      })
      .expect(200);
    expect(res.body.value.recorded).to.equal(true);
    await wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script: 'xenon: bookmark', args: [] })
      .expect(400);
    const view = await marks.read(ORG, sid);
    expect(view.bookmarks).to.have.length(1);
    expect(view.bookmarks[0]).to.deep.include({
      label: 'checkout opened',
      note: 'cart has 2',
      source: 'test',
    });
    expect(Date.parse(view.bookmarks[0]!.at)).to.be.within(before - 1000, Date.now());
    await timeline.flush();
    const entries = (await timeline.list(ORG, sid))!.items.map((e) => e.name);
    expect(entries).to.include('bookmark: checkout\nopened');
    await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);
  });

  it('adds, clears and removes marks: its author or an admin only, never in another organisation', async () => {
    await open();
    const sid = await newest();
    const now = Date.now();
    const a = await marks.addMark(ORG, ME, sid, rect(now - 1000));
    await marks.addMark(ORG, ME, sid, rect(now - 500));
    expect(await marks.clearMarks(ORG, sid, now)).to.equal(2);
    expect(await marks.clearMarks(ORG, sid, now)).to.equal(0);
    let err: any = await marks.addMark(ORG, ME, sid, rect(now - 3_600_000)).catch((e) => e);
    expect(err.message).to.contain('outside the session');
    err = await marks.addMark('org_other', ME, sid, rect(now)).catch((e) => e);
    expect(err.status).to.equal(404);
    err = await marks.remove(ORG, OTHER, sid, 'mark', a.id, false).catch((e) => e);
    expect(err.status).to.equal(403);
    await marks.remove(ORG, OTHER, sid, 'mark', a.id, true);
    expect(audited.map((e) => [e.action, e.detail.own])).to.deep.equal([
      ['session.mark_remove', false],
    ]);
    expect((await marks.read(ORG, sid)).marks).to.have.length(1);
  });

  /** The newest session made a manual one of ME's, as the dashboard's take control leaves it. */
  const manualOfMe = async () => {
    await open();
    const sid = await newest();
    await db.$executeRawUnsafe(`UPDATE "Session" SET origin = 'manual' WHERE id = $1`, sid);
    await db.sessionRequest.update({
      where: { id: sid },
      data: { createdByType: ME.type, createdById: ME.id },
    });
    return sid;
  };
  const keptOf = async (sid: string) =>
    (
      (await db.$queryRawUnsafe(
        `SELECT kept_reason, kept_by_id FROM "Session" WHERE id = $1`,
        sid,
      )) as any[]
    )[0];

  it('a mark or bookmark by the creator keeps with its reason in the same transaction; a failed insert keeps nothing', async () => {
    // One device, so one session: first a bookmark whose insert fails, then a mark.
    const sid = await manualOfMe();
    await db.recordingBookmark.createMany({
      data: Array.from({ length: MAX_BOOKMARKS_PER_SESSION }, (_, i) => ({
        organizationId: ORG,
        sessionId: sid,
        at: new Date(),
        label: `b${i}`,
        source: 'user',
        createdByType: 'user',
        createdById: ME.id,
      })),
    });
    const err: any = await marks
      .addBookmark(ORG, ME, sid, { label: 'one more' }, 'user', person(ME.id))
      .catch((e) => e);
    expect([err.status, err.code]).to.deep.equal([409, 'too_many']);
    expect(await keptOf(sid)).to.deep.equal({ kept_reason: null, kept_by_id: null });

    await marks.addMark(ORG, ME, sid, rect(Date.now()), person(ME.id));
    expect(await keptOf(sid)).to.deep.equal({ kept_reason: 'mark', kept_by_id: ME.id });
  });

  it("a creator's bookmark keeps an unkept manual session with reason bookmark", async () => {
    const sid = await manualOfMe();
    await marks.addBookmark(ORG, ME, sid, { label: 'now' }, 'user', person(ME.id));
    expect(await keptOf(sid)).to.deep.equal({ kept_reason: 'bookmark', kept_by_id: ME.id });
  });

  it("someone else's mark or bookmark on an unkept manual session is 409 manual_not_kept and stores nothing", async () => {
    const sid = await manualOfMe();
    const admin = person(OTHER.id, 'org_admin');
    for (const run of [
      () => marks.addMark(ORG, OTHER, sid, rect(Date.now()), admin),
      () => marks.addBookmark(ORG, OTHER, sid, { label: 'x' }, 'user', admin),
    ]) {
      const err: any = await run().catch((e) => e);
      expect([err.status, err.code, err.message]).to.deep.equal([
        409,
        'manual_not_kept',
        'the tester has not kept this session',
      ]);
    }
    const view = await marks.read(ORG, sid);
    expect([view.marks.length, view.bookmarks.length]).to.deep.equal([0, 0]);
    expect((await keptOf(sid)).kept_reason).to.equal(null);
  });

  it('caps bookmarks per session', async () => {
    await open();
    const sid = await newest();
    await db.recordingBookmark.createMany({
      data: Array.from({ length: MAX_BOOKMARKS_PER_SESSION }, (_, i) => ({
        organizationId: ORG,
        sessionId: sid,
        at: new Date(),
        label: `b${i}`,
        source: 'test',
        createdByType: 'user',
        createdById: 'u',
      })),
    });
    const err: any = await marks
      .addBookmark(ORG, ME, sid, { label: 'one more' }, 'user')
      .catch((e) => e);
    expect(err.status).to.equal(409);
  });

  it('bundles the recordings clean, with each mark and bookmark placed in its part', async () => {
    await open();
    const sid = await newest();
    const session = await db.session.findUnique({ where: { id: sid } });
    const device = await db.device.findFirst({ where: { udid: 'pixel' } });
    const t0 = session.startTime.getTime();
    const video = (id: string, at: number | null, bytes: string) =>
      db.artifact.create({
        data: {
          id,
          organizationId: ORG,
          kind: 'video',
          objectKey: `orgs/${ORG}/artifacts/${id}`,
          contentType: 'video/mp4',
          sizeBytes: BigInt(bytes.length),
          sha256: 'ab'.repeat(32),
          name: `${id}.mp4`,
          sessionId: sid,
          deviceId: device.id,
          status: 'AVAILABLE',
          createdByType: 'node',
          createdById: 'n',
          mediaStartedAt: at === null ? null : new Date(at),
        },
      });
    await video('v2', t0 + 20_000, 'PART2');
    await video('v1', t0 + 1_000, 'PART1');
    await marks.addMark(ORG, ME, sid, rect(t0 + 5_000));
    await marks.addBookmark(ORG, ME, sid, { at: t0 + 25_000, label: 'after rotation' }, 'user');
    const view = await marks.read(ORG, sid);
    expect(view.parts.map((p) => [p.artifactId, p.approximate])).to.deep.equal([
      ['v1', false],
      ['v2', false],
    ]);

    const opened: string[] = [];
    const bundles = new ProofBundleService({
      marks,
      artifacts: {
        open: async (_o: string, id: string) => {
          opened.push(id);
          return Readable.from([Buffer.from(id === 'v1' ? 'PART1' : 'PART2')]);
        },
      } as any,
      timeline,
      audit: { record: async (e: any) => void audited.push(e) },
      hubVersion: 'test',
      groupMembers: async () => null,
    });
    const app = express();
    app.post('/bundle', (req, res) => {
      req.principal = BOOTSTRAP_PRINCIPAL;
      void bundles.serve(req, res, { sessionIds: [sid] });
    });
    const res = await request(app)
      .post('/bundle')
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const zip = unzip(res.body);
    const dir = `sessions/${sid}`;
    expect(zip.get(`${dir}/recording/part1.mp4`)!.toString()).to.equal('PART1');
    expect(zip.get(`${dir}/recording/part2.mp4`)!.toString()).to.equal('PART2');
    expect(opened).to.deep.equal(['v1', 'v2']);
    const placedMarks = JSON.parse(zip.get(`${dir}/marks.json`)!.toString());
    expect(placedMarks[0]).to.deep.include({ part: 1, offsetMs: 4_000 });
    const placedBookmarks = JSON.parse(zip.get(`${dir}/bookmarks.json`)!.toString());
    expect(placedBookmarks[0]).to.deep.include({ part: 2, offsetMs: 5_000 });
    const manifest = JSON.parse(zip.get('manifest.json')!.toString());
    expect(manifest.sessions[0].parts.map((p: any) => p.sha256)).to.deep.equal([
      'ab'.repeat(32),
      'ab'.repeat(32),
    ]);
    expect(zip.get('README.md')!.toString()).to.contain('part 2 @ 5.0 s: after rotation');
    expect(audited.at(-1)).to.deep.include({ action: 'session.proof_bundle' });
  });
});
