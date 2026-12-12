/**
 * Nodes whose Hub died (or that died with it): no close was ever handled, so their rows still say
 * ONLINE and their devices CONNECTED. The gateway sweeps Nodes nobody has heard from for the
 * lab's offline rule (NODE_STALE_MS) at attach and on a timer. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { ConnectionState } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { NODE_STALE_MS } from '../../src/node-gateway/health';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ENROLLMENT_TOKEN = 'silent-nodes-token';
const STALE = { id: 'node-stale', name: 'livesuite' };
const FRESH = { id: 'node-fresh', name: 'mac-fresh' };
const PHONE = 'R58M00001';
const reported = (udid: string) => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready: true,
  device_type: 'real' as const,
});

(TEST_DATABASE_URL ? describe : describe.skip)('Silent Node sweep (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let registry: DeviceRegistry;
  let leases: LeaseService;
  let server: http.Server;
  let gateway: NodeGateway | null;
  const fakes: FakeNode[] = [];

  const ago = (ms: number) => new Date(Date.now() - ms);
  const rowOn = (node: { name: string }, udid = PHONE) =>
    db.device.findUnique({ where: { udid_host: { udid, host: node.name } } });
  const acquire = (udid: string) =>
    leases.acquire({
      owner: { type: 'session', id: `s-${Math.random()}` },
      ttlMs: 60_000,
      udid,
      organizationId: ORG,
    });

  /** A Node row as a Hub that died left it: ONLINE, last heard from `heardMsAgo` ago. */
  async function nodeLeftOnline(node: { id: string; name: string }, heardMsAgo: number | null) {
    await db.node.create({
      data: {
        id: node.id,
        name: node.name,
        organizationId: ORG,
        status: 'ONLINE',
        lastHeartbeatAt: heardMsAgo === null ? null : ago(heardMsAgo),
      },
    });
  }

  async function startGateway(): Promise<NodeGateway> {
    gateway = new NodeGateway({ db, enrollmentToken: ENROLLMENT_TOKEN });
    gateway.attach(server);
    await gateway.sweepSilentNodes();
    return gateway;
  }

  before(() => {
    testDb = createTestDb('silent_nodes_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.node.deleteMany();
    registry = new DeviceRegistry(db);
    leases = new LeaseService(db);
    gateway = null;
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    for (const fake of fakes.splice(0)) await fake.disconnect().catch(() => undefined);
    if (gateway) await gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('disconnects the devices of a Node left ONLINE by a dead Hub when the gateway starts', async () => {
    await nodeLeftOnline(STALE, NODE_STALE_MS + 60_000);
    await registry.reconcile(STALE, [reported(PHONE)]);
    expect((await rowOn(STALE)).connectionState).to.equal(ConnectionState.CONNECTED);

    await startGateway();

    expect((await db.node.findUnique({ where: { id: STALE.id } })).status).to.equal('OFFLINE');
    const device = await rowOn(STALE);
    expect(device.connectionState).to.equal(ConnectionState.DISCONNECTED);
    expect(device.reportedReady).to.equal(false);
    // The lifecycle is left alone.
    expect(device.lifecycleState).to.equal('AVAILABLE');
    const events = await db.$queryRawUnsafe(
      `SELECT kind, to_state, cause, actor_type, actor_id, ref FROM device_events
        WHERE device_id = $1 AND kind = 'connection' ORDER BY id DESC LIMIT 1`,
      device.id,
    );
    expect(events[0]).to.include({
      to_state: ConnectionState.DISCONNECTED,
      cause: 'node.silent',
      actor_type: 'system',
      ref: STALE.id,
    });
  });

  it('lets the twin row of a phone moved to another Node be leased once the stale Node is swept', async () => {
    await nodeLeftOnline(STALE, NODE_STALE_MS + 60_000);
    await nodeLeftOnline(FRESH, 1_000);
    await registry.reconcile(STALE, [reported(PHONE)]);
    await registry.reconcile(FRESH, [reported(PHONE)]);
    // The bug: the stale twin's claim holds the phone back (XEN-104).
    expect(await acquire(PHONE)).to.equal(null);

    await startGateway();

    expect((await rowOn(FRESH)).connectionState).to.equal(ConnectionState.CONNECTED);
    expect((await db.node.findUnique({ where: { id: FRESH.id } })).status).to.equal('ONLINE');
    const granted = await acquire(PHONE);
    expect(granted?.device.host).to.equal(FRESH.name);
  });

  it('sweeps a Node left ONLINE that never heartbeated', async () => {
    await nodeLeftOnline(STALE, null);
    await registry.reconcile(STALE, [reported(PHONE)]);
    await startGateway();
    expect((await rowOn(STALE)).connectionState).to.equal(ConnectionState.DISCONNECTED);
  });

  it('sweeps a Node left OFFLINE with reachable devices by a Hub that died mid-close', async () => {
    await nodeLeftOnline(STALE, NODE_STALE_MS + 60_000);
    await registry.reconcile(STALE, [reported(PHONE)]);
    await db.node.update({ where: { id: STALE.id }, data: { status: 'OFFLINE' } });
    await startGateway();
    expect((await rowOn(STALE)).connectionState).to.equal(ConnectionState.DISCONNECTED);
  });

  it('drops a Node connected here whose row another Hub swept, so it reconnects and reports again', async () => {
    const gw = await startGateway();
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`;
    const fake = new FakeNode(url);
    fakes.push(fake);
    await fake.connect({ name: 'mac-swept', enrollmentToken: ENROLLMENT_TOKEN });
    const node = await db.node.findUnique({ where: { name: 'mac-swept' } });
    await registry.reconcile({ id: node.id, name: node.name }, [reported(PHONE)]);
    // What another Hub's sweep leaves behind.
    await db.node.update({ where: { id: node.id }, data: { status: 'OFFLINE' } });
    await registry.markNodeDisconnected(node.id);

    const down = once(gw, 'node:down');
    fake.heartbeat();
    const [event] = await down;
    expect(event.nodeId).to.equal(node.id);
  });

  it('leaves a Node heard from recently alone: it may be connected to another Hub', async () => {
    await nodeLeftOnline(FRESH, NODE_STALE_MS - 10_000);
    await registry.reconcile(FRESH, [reported(PHONE)]);
    await startGateway();
    expect((await db.node.findUnique({ where: { id: FRESH.id } })).status).to.equal('ONLINE');
    expect((await rowOn(FRESH)).connectionState).to.equal(ConnectionState.CONNECTED);
    expect(
      await db.$queryRawUnsafe(`SELECT 1 FROM device_events WHERE cause = 'node.silent'`),
    ).to.have.length(0);
  });

  it('never sweeps a Node connected to this gateway, however old its heartbeat row', async () => {
    const gw = await startGateway();
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`;
    const fake = new FakeNode(url);
    fakes.push(fake);
    await fake.connect({ name: 'mac-live', enrollmentToken: ENROLLMENT_TOKEN });
    const node = await db.node.findUnique({ where: { name: 'mac-live' } });
    await registry.reconcile({ id: node.id, name: node.name }, [reported(PHONE)]);
    await db.node.update({
      where: { id: node.id },
      data: { lastHeartbeatAt: ago(NODE_STALE_MS + 60_000) },
    });

    await gw.sweepSilentNodes();

    expect((await db.node.findUnique({ where: { id: node.id } })).status).to.equal('ONLINE');
    expect((await rowOn(node)).connectionState).to.equal(ConnectionState.CONNECTED);
  });

  it('keeps a lease on a swept device until it expires on its own clock', async () => {
    await nodeLeftOnline(STALE, 1_000);
    await registry.reconcile(STALE, [reported(PHONE)]);
    const held = await acquire(PHONE);
    expect(held).to.not.equal(null);
    await db.node.update({
      where: { id: STALE.id },
      data: { lastHeartbeatAt: ago(NODE_STALE_MS + 60_000) },
    });

    await startGateway();

    expect((await rowOn(STALE)).connectionState).to.equal(ConnectionState.DISCONNECTED);
    const lease = await db.deviceLease.findUnique({ where: { id: held!.lease.id } });
    expect(lease.state).to.equal('ACTIVE');
    expect((await rowOn(STALE)).lifecycleState).to.equal('LEASED');
  });
});
