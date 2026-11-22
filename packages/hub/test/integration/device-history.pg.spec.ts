/**
 * Device state history (DEV-010, XEN-101): every change of a device's lifecycle or connection state
 * leaves a `device_events` row saying what caused it and who. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { withAuditContext } from '../../src/audit/context';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { DeviceAdminService } from '../../src/device/DeviceAdminService';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const NODE = { id: 'node-1', name: 'mac-1' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (udid: string, ready = true) => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready,
});

(TEST_DATABASE_URL ? describe : describe.skip)('Device state history (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let registry: DeviceRegistry;
  let leases: LeaseService;
  let admin: DeviceAdminService;

  const history = async (udid: string) => {
    const device = await db.device.findFirst({ where: { udid } });
    const rows = await db.deviceStateEvent.findMany({
      where: { deviceId: device.id },
      orderBy: { id: 'asc' },
    });
    return rows.map((r: any) => ({
      kind: r.kind,
      from: r.fromState,
      to: r.toState,
      event: r.event,
      cause: r.cause,
      actor: `${r.actorType}:${r.actorId}`,
      ref: r.ref,
      org: r.organizationId,
    }));
  };

  before(() => {
    testDb = createTestDb('device_history_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    registry = new DeviceRegistry(db);
    leases = new LeaseService(db);
    admin = new DeviceAdminService(db);
  });

  it('records a new device, its unplug and its return as the Node reported them', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await registry.reconcile(NODE, []);
    await registry.reconcile(NODE, [reported('a', false)]);
    await registry.markNodeDisconnected(NODE.id);

    const node = 'node:node-1';
    expect(await history('a')).to.deep.equal([
      {
        kind: 'lifecycle',
        from: null,
        to: 'AVAILABLE',
        event: 'REGISTER+READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: null,
        to: 'CONNECTED',
        event: 'REPORTED_READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'CONNECTED',
        to: 'DISCONNECTED',
        event: 'LOST',
        cause: 'inventory.missing',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'DISCONNECTED',
        to: 'NOT_READY',
        event: 'REPORTED_NOT_READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'NOT_READY',
        to: 'DISCONNECTED',
        event: 'LOST',
        cause: 'node.disconnected',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
    ]);
  });

  it('a report that changes nothing records nothing', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    const before = (await history('a')).length;
    await registry.reconcile(NODE, [reported('a')]);
    expect(await history('a')).to.have.length(before);
  });

  it('names the lease, and who asked, for grants, releases and expiries', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    const asUser = <T>(fn: () => Promise<T>) =>
      withAuditContext({ actor: { type: 'user', id: 'u-1' }, ip: null }, fn);

    const first = (await asUser(() =>
      leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'a',
      }),
    ))!;
    await asUser(() => leases.release(first.lease.id, first.lease.fencingToken));
    const second = (await leases.acquire({
      organizationId: ORG,
      owner: { type: 'session', id: 's-2' },
      ttlMs: 100,
      udid: 'a',
    }))!;
    await sleep(200);
    await asUser(() => leases.expireDue());

    const lifecycle = (await history('a')).filter((r: any) => r.kind === 'lifecycle').slice(1);
    expect(lifecycle.map((r: any) => [r.from, r.to, r.cause, r.actor, r.ref])).to.deep.equal([
      ['AVAILABLE', 'LEASED', 'lease.acquired', 'user:u-1', first.lease.id],
      ['LEASED', 'AVAILABLE', 'lease.released', 'user:u-1', first.lease.id],
      ['AVAILABLE', 'LEASED', 'lease.acquired', 'system:hub', second.lease.id],
      // Expiry is the Hub's doing even when a request's sweep found it.
      ['LEASED', 'AVAILABLE', 'lease.expired', 'system:hub', second.lease.id],
    ]);
    // Without device.cleanup on its Node the device came straight back, and the row says so.
    const released = (
      await db.deviceStateEvent.findMany({ where: { cause: 'lease.released' } })
    )[0];
    expect(released.event).to.equal('RELEASE+CLEANUP_SUCCEEDED');
    expect(released.reason).to.match(/does not run cleanup/);
  });

  it('records operator changes with the operator and the reason', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await withAuditContext({ actor: { type: 'user', id: 'ops' }, ip: null }, async () => {
      await admin.enterMaintenance(ORG, 'a', 'battery swollen');
      await admin.exitMaintenance(ORG, 'a');
    });
    const rows = await db.deviceStateEvent.findMany({
      where: { kind: 'lifecycle', cause: { startsWith: 'device.' } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r: any) => [r.toState, r.event, r.cause, r.actorId, r.reason])).to.deep.equal([
      ['MAINTENANCE', 'ENTER_MAINTENANCE', 'device.maintenance_enter', 'ops', 'battery swollen'],
      ['AVAILABLE', 'EXIT_MAINTENANCE', 'device.maintenance_exit', 'ops', null],
    ]);
  });

  it('still records a change whose writer named no cause', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await db.device.updateMany({ where: { udid: 'a' }, data: { lifecycleState: 'MAINTENANCE' } });
    const last = (await history('a')).pop();
    expect(last).to.include({
      kind: 'lifecycle',
      from: 'AVAILABLE',
      to: 'MAINTENANCE',
      cause: null,
    });
  });
});
