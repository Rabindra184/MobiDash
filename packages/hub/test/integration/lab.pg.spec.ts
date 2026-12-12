/**
 * Lab operations (docs/adr/0033) against a real Postgres: health, utilisation from device events,
 * Prometheus metrics, and alerts that open and resolve once, with their webhook. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { DeviceState } from '@xenon-device-management/core';
import { LabService } from '../../src/lab/LabService';
import { AlertService } from '../../src/lab/AlertService';
import { RunHistory } from '../../src/session/RunHistory';
import { makeLabRouter, makeMetricsRouter } from '../../src/routers/v1-lab.router';
import { WebhookEndpointService } from '../../src/webhooks/v1/WebhookEndpointService';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = 'org_default';
const H = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms);

(TEST_DATABASE_URL ? describe : describe.skip)('Lab operations (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let lab: LabService;
  const audited: any[] = [];

  const node = (id: string, status: string, heartbeat: Date | null) =>
    db.node.create({
      data: { id, name: id, host: id, status, lastHeartbeatAt: heartbeat, organizationId: ORG },
    });
  async function device(
    udid: string,
    nodeId: string,
    lifecycle: string,
    connection = 'CONNECTED',
    connectionChangedAt?: Date,
  ) {
    const d = await db.device.create({
      data: {
        udid,
        host: nodeId,
        nodeId,
        name: udid,
        platform: 'android',
        sdk: '14',
        lifecycleState: lifecycle,
        connectionState: connection,
      },
    });
    if (connectionChangedAt) {
      // The trigger stamps it on change; set it back to when the device dropped.
      await db.device.update({ where: { id: d.id }, data: { connectionChangedAt } });
    }
    return d.id as string;
  }
  const event = (
    deviceId: string,
    kind: string,
    to: string,
    at: Date,
    cause: string | null = null,
  ) =>
    db.$executeRawUnsafe(
      `INSERT INTO device_events (organization_id, device_id, occurred_at, kind, to_state, cause)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ORG,
      deviceId,
      at,
      kind,
      to,
      cause,
    );
  const waiting = (queuedAt: Date, groupId: string | null = null) =>
    db.$executeRawUnsafe(
      `INSERT INTO session_requests (id, state, capabilities, priority, lease_ttl_ms, attempts,
         organization_id, queued_at, deadline_at, group_id, kind)
       VALUES ($1, 'QUEUED', '{}'::jsonb, 0, 60000, 0, $2, $3, now() + interval '1 hour', $4, 'session')`,
      randomUUID(),
      ORG,
      queuedAt,
      groupId,
    );

  function api(
    principal: Principal = BOOTSTRAP_PRINCIPAL,
    alerts = new AlertService(db, undefined, { graceMs: 0 }),
  ) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.principal = principal;
      next();
    });
    app.use('/lab', makeLabRouter(lab, alerts));
    app.use('/metrics', makeMetricsRouter(lab, alerts));
    return request(app);
  }

  before(() => {
    testDb = createTestDb('lab_ops_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    audited.length = 0;
    for (const table of [
      'labAlert',
      'labAlertSettings',
      'webhookEndpoint',
      'session',
      'sessionRequest',
      'deviceLease',
      'device',
      'node',
    ]) {
      await db[table].deleteMany();
    }
    await db.$executeRawUnsafe('DELETE FROM webhook_deliveries');
    lab = new LabService(db, new RunHistory(db));
  });

  it('says what needs attention: dead Nodes once, not each of their devices', async () => {
    await node('mac-up', 'ONLINE', new Date());
    await node('mac-down', 'OFFLINE', ago(10 * 60_000));
    await device('ok', 'mac-up', DeviceState.AVAILABLE);
    await device('broken', 'mac-up', DeviceState.QUARANTINED);
    await device('unplugged', 'mac-up', DeviceState.AVAILABLE, 'DISCONNECTED', ago(H));
    await device('on-dead-node', 'mac-down', DeviceState.AVAILABLE, 'DISCONNECTED', ago(H));
    await waiting(ago(20 * 60_000));
    const group = randomUUID();
    await waiting(ago(60_000), group);
    await waiting(ago(60_000), group);

    const health = (await api().get('/lab/health').expect(200)).body;
    expect(health.nodes.map((n: any) => [n.name, n.status])).to.deep.equal([
      ['mac-down', 'offline'],
      ['mac-up', 'online'],
    ]);
    expect(health.attention.map((a: any) => [a.kind, a.name])).to.have.deep.members([
      ['node_offline', 'mac-down'],
      ['device_quarantined', 'broken'],
      ['device_offline', 'unplugged'],
    ]);
    expect(health.devices.byLifecycle).to.deep.equal({ AVAILABLE: 3, QUARANTINED: 1 });
    expect(health.queue.waiting).to.equal(2);
    expect(health.queue.oldestWaitMs).to.be.at.least(20 * 60_000 - 5_000);
  });

  it("splits each device's time from its events, and a Node sums its devices", async () => {
    await node('mac-up', 'ONLINE', new Date());
    const id = await device('pixel', 'mac-up', DeviceState.AVAILABLE);
    // Before the window: available and connected. In it: leased for 6 h, unplugged for 2 h.
    await event(id, 'lifecycle', 'AVAILABLE', ago(48 * H));
    await event(id, 'connection', 'CONNECTED', ago(48 * H));
    await event(id, 'lifecycle', 'LEASED', ago(20 * H));
    await event(id, 'lifecycle', 'AVAILABLE', ago(14 * H));
    await event(id, 'connection', 'DISCONNECTED', ago(10 * H));
    await event(id, 'connection', 'CONNECTED', ago(8 * H));
    const byDevice = (await api().get('/lab/utilisation?days=1').expect(200)).body;
    const [row] = byDevice.items;
    const hours = (ms: number) => Math.round(ms / 60_000) / 60;
    expect(hours(row.knownMs)).to.be.closeTo(24, 0.02);
    expect(hours(row.shares.inUse)).to.be.closeTo(6, 0.02);
    expect(hours(row.shares.offline)).to.be.closeTo(2, 0.02);
    expect(row.utilisation).to.be.closeTo(0.25, 0.001);
    expect(row.availability).to.be.closeTo(1 - 2 / 24, 0.001);
    const byNode = (await api().get('/lab/utilisation?days=1&by=node').expect(200)).body;
    expect(byNode.items[0]).to.include({ id: 'mac-up', name: 'mac-up', devices: 1 });
    expect(byNode.items[0].shares.inUse).to.equal(row.shares.inUse);
  });

  /** A lease-only session on `deviceId`, with its request and lease, as the v1 path leaves it. */
  async function leasedSession(
    id: string,
    deviceId: string,
    o: { status: string; start: Date; manual?: { kept: boolean } },
  ) {
    const lease = await db.deviceLease.create({
      data: {
        deviceId,
        ownerType: 'session',
        ownerId: id,
        organizationId: ORG,
        expiresAt: new Date(Date.now() + H),
        state: o.status === 'running' ? 'ACTIVE' : 'RELEASED',
      },
    });
    await db.sessionRequest.create({
      data: {
        id,
        state: o.status === 'running' ? 'ALLOCATED' : 'ENDED',
        capabilities: {},
        leaseTtlMs: 120_000,
        organizationId: ORG,
        createdByType: 'user',
        createdById: 'tester',
        deadlineAt: new Date(Date.now() + 60_000),
        leaseId: lease.id,
      },
    });
    await db.session.create({
      data: {
        id,
        organizationId: ORG,
        status: o.status,
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'mac-up',
        hasLiveVideo: false,
        startTime: o.start,
        endTime: o.status === 'running' ? null : new Date(o.start.getTime() + 60_000),
        deviceUdid: 'pixel',
        devicePlatform: 'android',
        deviceVersion: '14',
        origin: o.manual ? 'manual' : 'test',
        keptAt: o.manual?.kept ? new Date() : null,
      },
    });
  }

  it('lab session status counts and running count leave out manual rows; device utilisation still counts the held device', async () => {
    await node('mac-up', 'ONLINE', new Date());
    const id = await device('pixel', 'mac-up', DeviceState.LEASED);
    await event(id, 'lifecycle', 'AVAILABLE', ago(48 * H));
    await event(id, 'connection', 'CONNECTED', ago(48 * H));
    // A test ran 6 h to 5 h ago; a manual session has held the device for the last 2 h.
    await event(id, 'lifecycle', 'LEASED', ago(6 * H));
    await event(id, 'lifecycle', 'AVAILABLE', ago(5 * H));
    await event(id, 'lifecycle', 'LEASED', ago(2 * H));
    await leasedSession('t-pass', id, { status: 'success', start: ago(6 * H) });
    await leasedSession('m-kept', id, {
      status: 'failed',
      start: ago(4 * H),
      manual: { kept: true },
    });
    await leasedSession('m-unkept', id, {
      status: 'running',
      start: ago(2 * H),
      manual: { kept: false },
    });

    const health = (await api().get('/lab/health').expect(200)).body;
    expect(health.last24h).to.include({ sessions: 1, passed: 1, failed: 0, running: 0 });

    const metrics = (await api().get('/metrics').expect(200)).text;
    expect(metrics).to.contain('xenon_sessions_running 0');
    expect(metrics).to.contain('xenon_sessions_last_24h{result="passed"} 1');
    expect(metrics).to.contain('xenon_sessions_last_24h{result="failed"} 0');
    expect(metrics).to.contain('xenon_sessions_last_24h{result="other"} 0');

    const [row] = (await api().get('/lab/utilisation?days=1').expect(200)).body.items;
    expect(row).to.include({ sessions: 1, passed: 1, failed: 0 });
    // The manual session's hold is in use all the same: time comes from the device's events.
    const hours = (ms: number) => Math.round(ms / 60_000) / 60;
    expect(hours(row.shares.inUse)).to.be.closeTo(3, 0.02);
  });

  it('serves Prometheus text that parses, with no udid or name in a label', async () => {
    await node('mac-up', 'ONLINE', new Date());
    await device('secret-udid-123', 'mac-up', DeviceState.AVAILABLE);
    const res = await api().get('/metrics').expect(200);
    expect(res.headers['content-type']).to.contain('text/plain');
    const lines = res.text.trim().split('\n');
    for (const line of lines) {
      expect(line, line).to.match(
        /^(# (HELP|TYPE) [a-z_][a-z0-9_]* .+|[a-z_][a-z0-9_]*(\{[a-z_]+="[^"]*"(,[a-z_]+="[^"]*")*\})? -?[0-9.]+)$/,
      );
    }
    expect(res.text).to.contain(
      'xenon_devices{state="AVAILABLE",connection="CONNECTED",platform="android"} 1',
    );
    expect(res.text).to.contain('xenon_nodes{status="online"} 1');
    expect(res.text).to.not.contain('secret-udid-123');
  });

  it('opens an alert once, however many Hubs sweep, and resolves it, each with a webhook', async () => {
    await new WebhookEndpointService(db, { allowPrivate: true }).create(
      ORG,
      { type: 'user', id: 'u1' },
      { url: 'http://127.0.0.1:9/hook', events: ['lab_alert'] },
    );
    await node('mac-down', 'OFFLINE', ago(10 * 60_000));
    await device('on-dead-node', 'mac-down', DeviceState.AVAILABLE, 'DISCONNECTED', ago(H));
    const hubs = [1, 2, 3].map(() => new AlertService(db, undefined, { graceMs: 0 }));
    await Promise.all(hubs.map((h) => h.sweep()));
    await hubs[0].sweep();
    const alerts = await hubs[0].list(ORG, { state: 'all' });
    expect(alerts.map((a: any) => [a.kind, a.subjectName, a.state])).to.deep.equal([
      ['node_offline', 'mac-down', 'open'],
    ]);
    const deliveries = async () =>
      (await db.$queryRawUnsafe(`SELECT payload FROM webhook_deliveries WHERE event = 'lab_alert'
        ORDER BY created_at`)) as any[];
    expect((await deliveries()).map((d) => d.payload.state)).to.deep.equal(['open']);

    await db.node.update({
      where: { id: 'mac-down' },
      data: { status: 'ONLINE', lastHeartbeatAt: new Date() },
    });
    await db.device.updateMany({ data: { connectionState: 'CONNECTED' } });
    await Promise.all(hubs.map((h) => h.sweep()));
    expect((await deliveries()).map((d) => d.payload.state)).to.deep.equal(['open', 'resolved']);
    expect((await deliveries())[1].payload).to.include({
      kind: 'node_offline',
      subjectName: 'mac-down',
    });
  });

  it('alerts on a device unplugged long on a live Node and on a stalled queue, never in maintenance', async () => {
    await node('mac-up', 'ONLINE', new Date());
    await device('unplugged', 'mac-up', DeviceState.AVAILABLE, 'DISCONNECTED', ago(H));
    await device('fixing', 'mac-up', DeviceState.MAINTENANCE, 'DISCONNECTED', ago(H));
    await device('just-now', 'mac-up', DeviceState.AVAILABLE, 'DISCONNECTED', ago(60_000));
    await waiting(ago(20 * 60_000));
    const alerts = new AlertService(db, undefined, { graceMs: 0 });
    expect(await alerts.sweep()).to.deep.equal({ opened: 2, resolved: 0 });
    expect((await alerts.list(ORG)).map((a: any) => [a.kind, a.subjectName])).to.have.deep.members([
      ['device_offline', 'unplugged'],
      ['queue_stalled', null],
    ]);
  });

  it('raises no offline alert for a draining or revoked Node (ADR-0063)', async () => {
    await node('mac-drain', 'OFFLINE', ago(10 * 60_000));
    await node('mac-revoked', 'OFFLINE', ago(10 * 60_000));
    await db.node.update({ where: { id: 'mac-drain' }, data: { drainedAt: new Date() } });
    await db.node.update({ where: { id: 'mac-revoked' }, data: { revokedAt: new Date() } });
    const alerts = new AlertService(db, undefined, { graceMs: 0 });

    expect(await alerts.sweep()).to.deep.equal({ opened: 0, resolved: 0 });
  });

  it('raises nothing during the grace after a Hub starts', async () => {
    await node('mac-down', 'OFFLINE', ago(10 * 60_000));
    const fresh = new AlertService(db);
    expect(await fresh.sweep()).to.deep.equal({ opened: 0, resolved: 0 });
    expect(await db.labAlert.count()).to.equal(0);
  });

  it('changes thresholds for those who may, audited; 0 turns a rule off and resolves it', async () => {
    const alerts = new AlertService(
      db,
      { record: async (e: any) => void audited.push(e) },
      { graceMs: 0 },
    );
    await node('mac-down', 'OFFLINE', ago(10 * 60_000));
    await alerts.sweep();
    expect((await alerts.list(ORG)).length).to.equal(1);
    const viewer: Principal = {
      ...BOOTSTRAP_PRINCIPAL,
      role: 'viewer',
      platformAdmin: false,
      actor: { type: 'user', id: 'v' },
    };
    await api(viewer, alerts)
      .put('/lab/alert-settings')
      .send({ nodeOfflineMinutes: 0 })
      .expect(403);
    expect((await api(viewer, alerts).get('/lab/alert-settings').expect(200)).body).to.deep.equal({
      nodeOfflineMinutes: 5,
      deviceOfflineMinutes: 30,
      queueWaitMinutes: 15,
      canChange: false,
    });
    await api(BOOTSTRAP_PRINCIPAL, alerts)
      .put('/lab/alert-settings')
      .send({ nodeOfflineMinutes: -1 })
      .expect(400);
    const changed = (
      await api(BOOTSTRAP_PRINCIPAL, alerts)
        .put('/lab/alert-settings')
        .send({ nodeOfflineMinutes: 0 })
        .expect(200)
    ).body;
    expect(changed.nodeOfflineMinutes).to.equal(0);
    expect(audited.map((e) => [e.action, e.outcome])).to.deep.equal([
      ['lab.alert_settings', 'success'],
    ]);
    await alerts.sweep();
    expect(await alerts.list(ORG)).to.deep.equal([]);
  });
});
