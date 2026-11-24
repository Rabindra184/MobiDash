/**
 * Duplicate identity (DEV-013, XEN-104): one phone reported by two Nodes is two `Device` rows,
 * and neither may be handed out while the other has a claim on the phone. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { makeV1DeviceRouter } from '../../src/routers/v1-device.router';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_other';
const NODE_A = { id: 'node-a', name: 'mac-a' };
const NODE_B = { id: 'node-b', name: 'mac-b' };
const PHONE = 'R58M12345';
const reported = (udid: string, ready = true, deviceType: 'real' | 'emulator' = 'real') => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready,
  device_type: deviceType,
});

(TEST_DATABASE_URL ? describe : describe.skip)('Duplicate identity (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let registry: DeviceRegistry;
  let leases: LeaseService;

  const acquire = (udid?: string, organizationId = ORG) =>
    leases.acquire({
      owner: { type: 'session', id: `s-${Math.random()}` },
      ttlMs: 60_000,
      udid,
      organizationId,
    });
  const reserve = (udid: string) =>
    leases.reserve({ organizationId: ORG, udid, reservedBy: 'alice', ttlMs: 60_000 });
  const rowOn = async (node: { name: string }, udid = PHONE) =>
    db.device.findUnique({ where: { udid_host: { udid, host: node.name } } });

  before(async () => {
    testDb = createTestDb('duplicate_identity_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: OTHER },
      create: { id: OTHER, name: 'Other', slug: 'other' },
      update: {},
    });
    for (const [node, org] of [
      [NODE_A, ORG],
      [NODE_B, ORG],
    ] as const) {
      await db.node.upsert({
        where: { id: node.id },
        create: { id: node.id, name: node.name, organizationId: org },
        update: { organizationId: org },
      });
    }
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.node.updateMany({ data: { organizationId: ORG } });
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    registry = new DeviceRegistry(db);
    leases = new LeaseService(db);
  });

  it('hands out neither row while two Nodes report the same phone', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect(await acquire(PHONE)).to.equal(null);
    expect(await acquire()).to.equal(null);
    expect(await reserve(PHONE)).to.equal(null);
    // The connection state stays what the Nodes report.
    expect((await rowOn(NODE_A)).connectionState).to.equal('CONNECTED');
    expect((await rowOn(NODE_B)).connectionState).to.equal('CONNECTED');
  });

  it('counts a Node that reports the phone as not ready as a claim too', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_B, [reported(PHONE, false)]);
    expect(await acquire(PHONE)).to.equal(null);
  });

  it('hands the phone out again once one Node stops reporting it, or goes away', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    await registry.reconcile(NODE_B, []);
    const granted = await acquire(PHONE);
    expect(granted?.device.host).to.equal(NODE_A.name);
    await leases.release(granted!.lease.id, granted!.lease.fencingToken, 'done', {
      cleanup: false,
    });

    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect(await acquire(PHONE)).to.equal(null);
    await registry.markNodeDisconnected(NODE_A.id);
    expect((await acquire(PHONE))?.device.host).to.equal(NODE_B.name);
  });

  it('lets a session that already holds the phone renew and end when a second Node sees it', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    const held = await acquire(PHONE);
    expect(held?.device.host).to.equal(NODE_A.name);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect(await acquire(PHONE)).to.equal(null);
    const renewed = await leases.renew(held!.lease.id, held!.lease.fencingToken, 60_000);
    expect(renewed.state).to.equal('ACTIVE');
    expect(
      await leases.release(held!.lease.id, held!.lease.fencingToken, 'done', { cleanup: false }),
    ).to.equal(true);
  });

  it('does not hand out the new row while the old one still holds a lease, though unplugged', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    const held = await acquire(PHONE);
    // The phone is moved mid-session: Node A loses it, Node B finds it.
    await registry.reconcile(NODE_A, []);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect((await rowOn(NODE_A)).connectionState).to.equal('DISCONNECTED');
    expect(await acquire(PHONE)).to.equal(null);
    expect(await reserve(PHONE)).to.equal(null);
    // Once that lease ends, the move is complete and the new row is the phone.
    await leases.release(held!.lease.id, held!.lease.fencingToken, 'done', { cleanup: false });
    expect((await acquire(PHONE))?.device.host).to.equal(NODE_B.name);
  });

  it('treats a phone moved between Nodes, with no lease left on the old row, as a move', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_A, []);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect((await acquire(PHONE))?.device.host).to.equal(NODE_B.name);
  });

  it('leaves emulators alone: emulator-5554 on two hosts is two devices', async () => {
    await registry.reconcile(NODE_A, [reported('emulator-5554', true, 'emulator')]);
    await registry.reconcile(NODE_B, [reported('emulator-5554', true, 'emulator')]);
    expect(await acquire('emulator-5554')).to.not.equal(null);
    expect(await acquire('emulator-5554')).to.not.equal(null);
  });

  it('only compares devices within one organisation', async () => {
    await db.node.update({ where: { id: NODE_B.id }, data: { organizationId: OTHER } });
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    expect((await rowOn(NODE_B)).organizationId).to.equal(OTHER);
    expect((await acquire(PHONE, ORG))?.device.host).to.equal(NODE_A.name);
    expect((await acquire(PHONE, OTHER))?.device.host).to.equal(NODE_B.name);
  });

  it('never grants both rows when two requests race for the same phone', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE)]);
    await registry.reconcile(NODE_A, []);
    // Node B reports the phone while two requests are in flight for it.
    const results = await Promise.all([
      acquire(PHONE),
      registry.reconcile(NODE_B, [reported(PHONE)]).then(() => acquire(PHONE)),
      registry.reconcile(NODE_A, [reported(PHONE)]).then(() => acquire(PHONE)),
    ]);
    const granted = results.filter((r: any) => r && 'lease' in r);
    expect(granted.length).to.be.at.most(1);
  });

  it('flags both rows in the device list', async () => {
    await registry.reconcile(NODE_A, [reported(PHONE), reported('solo')]);
    await registry.reconcile(NODE_B, [reported(PHONE)]);
    const app = express();
    app.use((req, _res, next) => {
      (req as any).principal = {
        orgId: ORG,
        role: 'viewer',
        actor: { type: 'user', id: 'reader' },
        scopes: 'all',
        platformAdmin: false,
        via: 'session',
      } as unknown as Principal;
      next();
    });
    app.use('/devices', makeV1DeviceRouter(db, { isConnected: () => true }));
    const res = await request(app).get('/devices').expect(200);
    const flags = Object.fromEntries(
      res.body.map((d: any) => [`${d.udid}@${d.nodeId}`, d.identityConflict]),
    );
    expect(flags).to.deep.equal({
      [`${PHONE}@node-a`]: true,
      [`${PHONE}@node-b`]: true,
      'solo@node-a': false,
    });
  });
});
