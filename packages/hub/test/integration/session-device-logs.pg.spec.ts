/**
 * Live device logs and clipboard reads of a session's device (ADR-0029), against a real Postgres:
 * a fake Node opens the log channel as the Rust Node does, a viewer reads the streamed response.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import type { AuditEventInput as AuditEvent } from '../../src/audit/AuditService';
import type { Credential } from '../../src/auth/credentials';
import { requireAuth } from '../../src/auth/middleware';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { capabilitiesReader } from '../../src/device/capabilities';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { ClipboardService } from '../../src/session/ClipboardService';
import { DeviceLogError, DeviceLogService } from '../../src/session/DeviceLogService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { FakeNode, type FakeLogChannel } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const API_KEY = 'logs-key';
const SUPPORTED = [
  'lease.grant',
  'lease.end',
  'device.cleanup',
  'device.logs.open',
  'device.logs.close',
  'device.clipboard',
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The test resolver answers as configured, or with no one (a revoked key). */
let resolverMode: 'real' | 'null' = 'real';
class SwitchableResolver extends PrincipalResolver {
  async resolve(c: Credential | null): Promise<Principal | null> {
    return resolverMode === 'null' ? null : super.resolve(c);
  }
}

function engineer(id: string): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}

/** A viewer of the streamed response: its status, then one parsed event per line. */
class LogViewer {
  status = 0;
  body = '';
  readonly events: any[] = [];
  readonly ended: Promise<void>;
  private request!: http.ClientRequest;

  constructor(url: string, key = API_KEY) {
    this.ended = new Promise((resolve) => {
      this.request = http.get(url, { headers: { 'X-Xenon-API-Key': key } }, (res) => {
        this.status = res.statusCode ?? 0;
        let buffered = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          this.body += chunk;
          buffered += chunk;
          let nl: number;
          while ((nl = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, nl);
            buffered = buffered.slice(nl + 1);
            if (line && this.status === 200) this.events.push(JSON.parse(line));
          }
        });
        res.on('end', () => resolve());
        res.on('close', () => resolve());
      });
      this.request.on('error', () => resolve());
    });
  }

  leave(): void {
    this.request.destroy();
  }

  records(): any[] {
    return this.events.filter((e) => e.type === 'records').flatMap((e) => e.records);
  }

  async until(check: () => boolean, ms = 3_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for the log viewer');
      await sleep(20);
    }
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Live device logs and clipboard (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let deviceLogs: DeviceLogService;
    let sessions: LeasedSessionService;
    let node: FakeNode;
    let base: string;
    let audited: AuditEvent[];
    const viewers: LogViewer[] = [];

    const view = (sessionId: string, query = ''): LogViewer => {
      const v = new LogViewer(
        `${base}/xenon/api/v1/sessions/${sessionId}/device-log/live${query ? `?${query}` : ''}`,
      );
      viewers.push(v);
      return v;
    };
    const channel = async (): Promise<FakeLogChannel> => {
      for (let i = 0; i < 150 && node.logChannels.size === 0; i++) await sleep(20);
      const [only] = [...node.logChannels.values()];
      if (!only) throw new Error('the Node never opened a log channel');
      return only;
    };
    const get = async (path: string): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${base}${path}`, { headers: { 'X-Xenon-API-Key': API_KEY } });
      return { status: res.status, body: await res.json() };
    };
    const lease = async () => {
      const granted = await sessions.create(ME, {
        platformName: 'Android',
        'appium:udid': 'pixel',
      });
      expect(granted.status).to.equal('ALLOCATED');
      return granted as any;
    };

    before(() => {
      testDb = createTestDb('device_logs_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      resolverMode = 'real';
      audited = [];
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      const resolver = new SwitchableResolver({ bootstrapKey: API_KEY, devMode: false });
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
      const leases = new LeaseService(db);
      sessions = new LeasedSessionService({ leases, queue: new SessionQueue(db), gateway });
      const audit = { record: async (e: AuditEvent) => void audited.push(e) };
      deviceLogs = new DeviceLogService({
        db,
        sessions,
        leases,
        gateway,
        resolver,
        capabilitiesOf: capabilitiesReader(db),
        audit,
        openTimeoutMs: 1_500,
        recheckMs: 200,
      });
      const clipboard = new ClipboardService({
        sessions,
        leases,
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        audit,
      });
      const app = express();
      app.use('/xenon/api', requireAuth(resolver));
      app.use(
        '/xenon/api/v1/sessions',
        makeV1SessionRouter(sessions, undefined, undefined, undefined, { deviceLogs, clipboard }),
      );
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      gateway.attach(server);
      deviceLogs.attach(server);
      node = new FakeNode(`${base.replace('http', 'ws')}/ws/nodes`);
      await node.connect({
        name: 'mac-1',
        enrollmentToken: 'enroll',
        supportedCommands: SUPPORTED,
      });
      const stored = once(gateway, 'inventory');
      node.inventory([
        {
          udid: 'pixel',
          os_version: '17',
          capabilities: ['device.logs.open', 'device.clipboard', 'device.cleanup'],
        },
      ]);
      await stored;
    });

    afterEach(async () => {
      for (const v of viewers.splice(0)) v.leave();
      await node.crash();
      await deviceLogs.close();
      await gateway.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    it("streams the device's log under the session's lease, filtered on the Node", async () => {
      const granted = await lease();
      const viewer = view(granted.sessionId, 'level=w&process=com.example.shop&contains=checkout');
      const logs = await channel();
      // The lease's token: the Node refuses any other, and replays only the buffer its grant cleared.
      const command = node.executed.find((c) => c.command_type === 'device.logs.open')!;
      expect(command.fencing_token).to.equal(granted.fencingToken);
      expect(logs.params).to.deep.equal({
        stream_id: logs.streamId,
        min_level: 'W',
        process: 'com.example.shop',
        contains: 'checkout',
      });
      await viewer.until(() => viewer.events.some((e) => e.type === 'status'));
      expect(viewer.status).to.equal(200);
      expect(viewer.events[0]).to.deep.equal({
        type: 'status',
        state: 'streaming',
        source: 'logcat',
      });

      logs.batch([
        { level: 'E', tag: 'Pay', message: 'checkout failed', process: 'com.example.shop' },
      ]);
      logs.batch([], 7);
      // What the Node sends that is not a record is left out.
      logs.socket.send(JSON.stringify({ type: 'logs.batch', records: [{ level: 'X' }, null] }));
      logs.socket.send('not json');
      await viewer.until(() => viewer.events.filter((e) => e.type === 'records').length === 3);
      const batches = viewer.events.filter((e) => e.type === 'records');
      expect(batches[0].records).to.have.length(1);
      expect(batches[0].records[0]).to.include({
        level: 'E',
        tag: 'Pay',
        message: 'checkout failed',
      });
      expect(batches[1]).to.deep.equal({ type: 'records', records: [], dropped: 7 });
      expect(batches[2].records).to.deep.equal([]);

      // Audited once at the start, with the level and process but never the text or a line.
      const opened = audited.filter((e) => e.action === 'session.device_log_view');
      expect(opened).to.have.length(1);
      expect(opened[0]).to.deep.include({ outcome: 'success' });
      expect(opened[0].detail).to.include({ minLevel: 'W', process: 'com.example.shop' });
      expect(JSON.stringify(opened[0])).to.not.contain('checkout');
    });

    it('ends the view when the session ends, and tells the Node to stop', async () => {
      const granted = await lease();
      const viewer = view(granted.sessionId);
      const logs = await channel();
      await viewer.until(() => viewer.events.some((e) => e.type === 'status'));
      await sessions.end(granted.sessionId, ORG);
      // The real Node closes its views at lease.end, usually before the Hub's next re-check.
      logs.socket.close();
      await viewer.ended;
      expect(viewer.events.at(-1)).to.deep.equal({
        type: 'ended',
        reason: 'the session no longer holds the device',
      });
      for (let i = 0; i < 100 && node.logChannels.size > 0; i++) await sleep(20);
      expect(node.logChannels.size).to.equal(0);
      expect(logs.socket.readyState).to.be.oneOf([WebSocket.CLOSING, WebSocket.CLOSED]);
      expect(node.commands.some((c) => c.command_type === 'device.logs.close')).to.equal(true);
      expect(deviceLogs.openViews()).to.deep.equal([]);
    });

    it("ends the view when the viewer's credential stops resolving", async () => {
      const granted = await lease();
      const viewer = view(granted.sessionId);
      await channel();
      await viewer.until(() => viewer.events.some((e) => e.type === 'status'));
      resolverMode = 'null';
      await viewer.ended;
      expect(viewer.events.at(-1)).to.deep.equal({
        type: 'ended',
        reason: 'no longer allowed to view this log',
      });
    });

    it('ends the view when the Node stops reading, and when the viewer leaves', async () => {
      const granted = await lease();
      const first = view(granted.sessionId);
      const logs = await channel();
      await first.until(() => first.events.some((e) => e.type === 'status'));
      logs.socket.close();
      await first.ended;
      expect(first.events.at(-1)).to.deep.equal({ type: 'ended', reason: 'the device log ended' });

      const second = view(granted.sessionId);
      await second.until(() => second.events.some((e) => e.type === 'status'));
      expect(deviceLogs.openViews()).to.have.length(1);
      second.leave();
      for (let i = 0; i < 100 && deviceLogs.openViews().length > 0; i++) await sleep(20);
      expect(deviceLogs.openViews()).to.deep.equal([]);
    });

    it('refuses without a lease, for an unknown session, a bad filter, and past the limit', async () => {
      expect((await get('/xenon/api/v1/sessions/nope/device-log/live')).status).to.equal(404);
      const granted = await lease();
      const bad = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live?level=X`);
      expect(bad).to.deep.include({ status: 400 });
      expect(bad.body.error).to.equal('invalid_filter');
      const injected = await get(
        `/xenon/api/v1/sessions/${granted.sessionId}/device-log/live?process=${encodeURIComponent('a;reboot')}`,
      );
      expect(injected.status).to.equal(400);

      const open = [view(granted.sessionId), view(granted.sessionId), view(granted.sessionId)];
      for (const v of open) await v.until(() => v.events.some((e) => e.type === 'status'));
      const fourth = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live`);
      expect(fourth.status).to.equal(429);
      for (const v of open) v.leave();

      await sessions.end(granted.sessionId, ORG);
      const ended = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live`);
      expect(ended).to.deep.include({ status: 409 });
      expect(ended.body.error).to.equal('lease_not_held');
    });

    it("refuses someone else's session, a device without the capability, and a Node that fails", async () => {
      const granted = await lease();
      const other = engineer('someone-else');
      const refused = await deviceLogs.open(other, granted.sessionId, {}, null).catch((e) => e);
      expect(refused).to.be.instanceOf(DeviceLogError);
      expect(refused.status).to.equal(403);

      node.logsBehaviour = 'fail';
      const failed = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live`);
      expect(failed).to.deep.include({ status: 502 });
      expect(failed.body.error).to.equal('logs_failed');
      expect(audited.at(-1)).to.deep.include({
        action: 'session.device_log_view',
        outcome: 'failure',
      });

      node.logsBehaviour = 'never-connect';
      const late = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live`);
      expect(late.status).to.equal(504);
      expect(deviceLogs.openViews()).to.deep.equal([]);

      await db.device.updateMany({
        where: { udid: 'pixel' },
        data: { reportedCapabilities: JSON.stringify(['device.cleanup']) },
      });
      const unsupported = await get(`/xenon/api/v1/sessions/${granted.sessionId}/device-log/live`);
      expect(unsupported.status).to.equal(501);
    });

    it('accepts a log channel only from the Node it was asked of, for a view that exists', async () => {
      const connect = (id: string, headers: Record<string, string>) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/nodes/logs/${id}`, {
            headers,
          });
          ws.once('open', () => resolve(101));
          ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
          ws.once('error', () => resolve(0));
        });
      const own = { 'x-xenon-node-id': node.nodeId!, 'x-xenon-node-credential': node.credential! };
      expect(await connect('not-a-view', own)).to.equal(404);
      expect(
        await connect('not-a-view', {
          'x-xenon-node-id': node.nodeId!,
          'x-xenon-node-credential': 'x',
        }),
      ).to.equal(401);
      const granted = await lease();
      const viewer = view(granted.sessionId);
      const logs = await channel();
      await viewer.until(() => viewer.events.some((e) => e.type === 'status'));
      // The view already has its channel: a second one is refused.
      expect(await connect(logs.streamId, own)).to.equal(409);
    });

    it('reads the clipboard for the session, auditing its length but never the text', async () => {
      const granted = await lease();
      node.clipboardText = 'otp 123456';
      const read = await get(`/xenon/api/v1/sessions/${granted.sessionId}/clipboard`);
      expect(read).to.deep.equal({ status: 200, body: { text: 'otp 123456', truncated: false } });
      const command = node.executed.find((c) => c.command_type === 'device.clipboard')!;
      expect(command.fencing_token).to.equal(granted.fencingToken);
      const event = audited.find((e) => e.action === 'session.clipboard_read')!;
      expect(event).to.deep.include({ outcome: 'success' });
      expect(event.detail).to.include({ length: 10, truncated: false });
      expect(JSON.stringify(audited)).to.not.contain('123456');

      node.clipboardBehaviour = 'busy';
      const busy = await get(`/xenon/api/v1/sessions/${granted.sessionId}/clipboard`);
      expect(busy).to.deep.include({ status: 409 });
      expect(busy.body.error).to.equal('busy');

      await db.device.updateMany({
        where: { udid: 'pixel' },
        data: { reportedCapabilities: JSON.stringify(['device.logs.open']) },
      });
      expect((await get(`/xenon/api/v1/sessions/${granted.sessionId}/clipboard`)).status).to.equal(
        501,
      );
      await sessions.end(granted.sessionId, ORG);
      expect((await get(`/xenon/api/v1/sessions/${granted.sessionId}/clipboard`)).status).to.equal(
        409,
      );
      expect((await get('/xenon/api/v1/sessions/nope/clipboard')).status).to.equal(404);
    });
  },
);
