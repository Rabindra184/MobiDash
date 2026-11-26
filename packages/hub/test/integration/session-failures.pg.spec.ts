/**
 * Why a v1 session failed and its bug report (docs/adr/0036), through /wd/hub and a fake Node: the
 * category filed after a failed end, the Hub's own reasons, and what a report carries for whom.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { Readable, Writable } from 'stream';
import { inflateRawSync } from 'zlib';
import request from 'supertest';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { RESTRICTED_KINDS } from '../../src/artifacts/ArtifactService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { FailureAnalysis } from '../../src/failures/FailureAnalysis';
import { BugReportService, parseBugReportQuery } from '../../src/failures/BugReportService';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'failures-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const COMMANDS = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const NOT_LOCATED =
  'An element could not be located on the page using the given search parameters.';

/** The entries of a ZIP (stored or deflated), enough to read what a report holds. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLen);
    const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(dataAt, dataAt + size);
    out.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Stands in for ArtifactService: two files of a session, one of them a network capture. */
function fakeArtifacts(sessionId: () => string) {
  const files = [
    { id: 'shot-1', kind: 'screenshot', name: 'failure.png', bytes: 'PNGDATA' },
    { id: 'har-1', kind: 'network_capture', name: 'network.har', bytes: '{"log":{}}' },
  ];
  return {
    storageConfigured: true,
    opened: [] as string[],
    async list(_org: string, filter: { sessionId?: string }) {
      if (filter.sessionId !== sessionId()) return [];
      return files.map((f) => ({
        id: f.id,
        kind: f.kind,
        name: f.name,
        sizeBytes: f.bytes.length,
        createdAt: new Date().toISOString(),
      }));
    },
    async open(_org: string, id: string, hidden: readonly string[]) {
      const f = files.find((x) => x.id === id);
      if (!f || hidden.includes(f.kind)) return null;
      this.opened.push(id);
      return Readable.from([Buffer.from(f.bytes)]);
    },
  };
}

async function collect(write: (out: Writable) => Promise<void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  await write(sink);
  return Buffer.concat(chunks);
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Session failures and bug reports (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let automation: AutomationService;
    let failures: FailureAnalysis;
    let node: FakeNode;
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
      const history = new SessionHistory(db);
      failures = new FailureAnalysis({ db, flushTimeline: () => timeline.flush() });
      history.onFailed = (id) => failures.submit(id);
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
    const open = async () => {
      const res = await wd()
        .post('/wd/hub/session')
        .set('Authorization', BASIC)
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500 },
            firstMatch: [{}],
          },
        })
        .expect(200);
      return res.body.value.sessionId as string;
    };
    const xenonId = async () =>
      (await db.session.findFirst({ orderBy: { startTime: 'desc' }, select: { id: true } })).id;
    const stored = async (id: string) =>
      db.session.findUnique({ where: { id }, select: { status: true, failureCategory: true } });

    before(() => {
      testDb = createTestDb('session_failures_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      audited.length = 0;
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
      await start();
    });

    afterEach(async () => {
      await node?.crash();
      await automation?.close();
      await gateway?.close();
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    it("files a test's failed find as Element not found, from the command's own error", async () => {
      node.appium = (req) =>
        req.path.endsWith('/element')
          ? { status: 404, value: { error: 'no such element', message: NOT_LOCATED } }
          : undefined;
      const id = await open();
      await wd()
        .post(`/wd/hub/session/${id}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'id', value: 'com.acme:id/pay' })
        .expect(404);
      await wd()
        .post(`/wd/hub/session/${id}/execute/sync`)
        .set('Authorization', BASIC)
        .send({ script: 'xenon: status', args: [{ status: 'failed', reason: NOT_LOCATED }] })
        .expect(200);
      const sid = await xenonId();
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
      await failures.idle();
      expect(await stored(sid)).to.deep.equal({
        status: 'failed',
        failureCategory: 'ELEMENT_NOT_FOUND',
      });
      const view = await failures.read('org_default', sid);
      expect(view).to.deep.include({
        category: 'ELEMENT_NOT_FOUND',
        diagnosis: 'off',
        analysis: null,
      });
      expect(await failures.read('org_other', sid)).to.equal(null);
    });

    it('files a Node lost mid-session as Session lost, and a passed session not at all', async () => {
      const passed = await open();
      const passedId = await xenonId();
      await wd().delete(`/wd/hub/session/${passed}`).set('Authorization', BASIC).expect(200);
      await open();
      const lostId = await xenonId();
      // The Node's tunnel drops, as when its machine goes away.
      for (const socket of node.tunnels.values()) socket.close();
      for (let i = 0; i < 50 && (await stored(lostId)).status === 'running'; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await failures.idle();
      expect(await stored(lostId)).to.deep.equal({
        status: 'failed',
        failureCategory: 'SESSION_LOST',
      });
      expect((await stored(passedId)).failureCategory).to.equal(null);
    });

    it("builds a report from the run, and leaves a viewer's without the network capture", async () => {
      node.appium = (req) =>
        req.path.endsWith('/element')
          ? { status: 404, value: { error: 'no such element', message: NOT_LOCATED } }
          : undefined;
      const id = await open();
      const sid = await xenonId();
      await wd()
        .post(`/wd/hub/session/${id}/element`)
        .set('Authorization', BASIC)
        .send({ using: 'id', value: 'com.acme:id/pay' })
        .expect(404);
      await wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC).expect(200);
      await timeline.flush();
      const artifacts = fakeArtifacts(() => sid);
      const reports = new BugReportService({
        db,
        artifacts: artifacts as any,
        timeline,
        failures,
        audit: { record: async (e: any) => void audited.push(e) },
        hubVersion: 'test',
      });

      const asViewer = await reports.prepare({
        orgId: 'org_default',
        sessionId: sid,
        ...parseBugReportQuery({ mode: 'full' }),
        hidden: RESTRICTED_KINDS,
      });
      const viewerZip = unzip(await collect((out) => asViewer.write(out)));
      expect([...viewerZip.keys()]).to.include.members([
        'manifest.json',
        'README.md',
        'commands.json',
        'commands.txt',
        'screenshots/01-failure.png',
      ]);
      expect([...viewerZip.keys()].some((k) => k.startsWith('network/'))).to.equal(false);
      expect(artifacts.opened).to.deep.equal(['shot-1']);
      const manifest = JSON.parse(viewerZip.get('manifest.json')!.toString());
      expect(manifest.warnings.join(' ')).to.contain('network_capture left out');
      expect(manifest.lastCommand).to.deep.include({
        name: 'find element',
        detail: 'id com.acme:id/pay',
        status: 404,
        error: 'no such element',
      });
      expect(manifest).to.not.have.property('capabilities');
      expect(viewerZip.get('screenshots/01-failure.png')!.toString()).to.equal('PNGDATA');

      const asEngineer = await reports.prepare({
        orgId: 'org_default',
        sessionId: sid,
        ...parseBugReportQuery({ mode: 'slice', windowSec: '30' }),
        hidden: [],
      });
      const engineerZip = unzip(await collect((out) => asEngineer.write(out)));
      expect(engineerZip.get('network/network.har')!.toString()).to.equal('{"log":{}}');
      expect(audited.map((e) => [e.action, e.detail.network])).to.deep.equal([
        ['session.bug_report', false],
        ['session.bug_report', true],
      ]);

      // Another organisation's session is unknown, and so is a bad query.
      let status = 0;
      await reports
        .prepare({ orgId: 'org_other', sessionId: sid, mode: 'full', windowSec: 60, hidden: [] })
        .catch((e) => (status = e.status));
      expect(status).to.equal(404);
      expect(() => parseBugReportQuery({ mode: 'slice', windowSec: '2' })).to.throw('windowSec');
      expect(() => parseBugReportQuery({})).to.throw('mode');
    });
  },
);
