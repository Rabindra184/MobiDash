/**
 * LeaseService against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set:
 *
 *   docker run -d --rm --name xenon-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
 *   XENON_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54329/postgres \
 *     pnpm --filter @xenon/hub exec mocha test/integration/lease-service.pg.spec.ts
 *
 * Each run migrates a throwaway schema and drops it afterwards.
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as path from 'path';
import { DeviceState, disconnectDb, getDbClient } from '@xenon/core';
import { LeaseNotHeldError, LeaseService } from '../../src/lease/LeaseService';

const baseUrl = process.env.XENON_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(baseUrl ? describe : describe.skip)('LeaseService (real Postgres)', function () {
  this.timeout(120_000);

  const schema = `lease_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const owner = (id: string) => ({ type: 'session', id });
  let db: any;
  let leases: LeaseService;

  async function addDevice(udid: string, fields: Record<string, unknown> = {}): Promise<string> {
    const device = await db.device.create({
      data: {
        udid,
        host: 'node-a',
        platform: 'android',
        sdk: '14',
        lifecycleState: DeviceState.AVAILABLE,
        ...fields,
      },
    });
    return device.id;
  }

  const stateOf = async (id: string): Promise<string> =>
    (await db.device.findUnique({ where: { id } })).lifecycleState;

  before(() => {
    const url = new URL(baseUrl!);
    url.searchParams.set('schema', schema);
    process.env.DATABASE_URL = url.toString();
    execFileSync(
      'pnpm',
      ['exec', 'prisma', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
      {
        cwd: path.resolve(process.cwd(), '../core'),
        env: process.env,
        stdio: 'pipe',
      },
    );
    db = getDbClient();
    leases = new LeaseService(db);
  });

  after(async () => {
    if (db) await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await disconnectDb();
  });

  beforeEach(async () => {
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
  });

  it('grants a lease, marks the device LEASED and refuses a second owner', async () => {
    const id = await addDevice('d1');
    const first = await leases.acquire({ owner: owner('s1'), ttlMs: 60_000 });
    expect(first!.device.udid).to.equal('d1');
    expect(first!.lease.state).to.equal('ACTIVE');
    expect(typeof first!.lease.fencingToken).to.equal('bigint');
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);
    expect(await leases.acquire({ owner: owner('s2'), ttlMs: 60_000 })).to.equal(null);
    expect(await leases.isCurrent(id, first!.lease.fencingToken)).to.equal(true);
  });

  it('gives each device to exactly one of 50 concurrent requests', async () => {
    for (let i = 0; i < 10; i++) await addDevice(`d${i}`);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        leases.acquire({ owner: owner(`s${i}`), ttlMs: 60_000 }),
      ),
    );
    const granted = results.filter((r) => r !== null);
    expect(granted).to.have.length(10);
    expect(new Set(granted.map((r) => r!.device.id)).size).to.equal(10);
    expect(new Set(granted.map((r) => r!.lease.fencingToken)).size).to.equal(10);
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(10);
  });

  it('prefers the least recently leased device', async () => {
    await addDevice('a');
    await addDevice('b');
    const first = await leases.acquire({ owner: owner('s1'), ttlMs: 60_000 });
    await leases.release(first!.lease.id, first!.lease.fencingToken);
    const second = await leases.acquire({ owner: owner('s2'), ttlMs: 60_000 });
    expect(first!.device.udid).to.equal('a');
    expect(second!.device.udid).to.equal('b');
  });

  it('filters by platform, version prefix, udid and tags', async () => {
    await addDevice('ios-1', { platform: 'ios', sdk: '17.4', tags: '["smoke","tablet"]' });
    await addDevice('and-1', { platform: 'android', sdk: '14', tags: 'not json' });
    const request = (extra: object) =>
      leases.acquire({ owner: owner('s'), ttlMs: 60_000, ...extra });

    expect(await request({ platform: 'iOS', versionPrefix: '18' })).to.equal(null);
    expect(await request({ tags: ['smoke', 'phone'] })).to.equal(null);
    expect(await request({ udid: 'missing' })).to.equal(null);
    const ios = await request({ platform: 'iOS', versionPrefix: '17', tags: ['smoke'] });
    expect(ios!.device.udid).to.equal('ios-1');
    const android = await request({ udid: 'and-1' });
    expect(android!.device.udid).to.equal('and-1');
  });

  it('never leases a device that is not AVAILABLE', async () => {
    await addDevice('q', { lifecycleState: DeviceState.QUARANTINED });
    await addDevice('m', { lifecycleState: DeviceState.MAINTENANCE });
    await addDevice('x', { lifecycleState: DeviceState.DISCONNECTED });
    expect(await leases.acquire({ owner: owner('s'), ttlMs: 60_000 })).to.equal(null);
  });

  it('release frees the device, is safe to repeat and rejects a wrong token', async () => {
    const id = await addDevice('d1');
    const { lease } = (await leases.acquire({ owner: owner('s1'), ttlMs: 60_000 }))!;
    let error: unknown;
    await leases.release(lease.id, lease.fencingToken + 1n).catch((e) => (error = e));
    expect(error).to.be.instanceOf(LeaseNotHeldError);
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);

    expect(await leases.release(lease.id, lease.fencingToken)).to.equal(true);
    expect(await leases.release(lease.id, lease.fencingToken)).to.equal(false);
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
    expect(await leases.isCurrent(id, lease.fencingToken)).to.equal(false);
  });

  it('renew extends a held lease', async () => {
    await addDevice('d1');
    const { lease } = (await leases.acquire({ owner: owner('s1'), ttlMs: 2_000 }))!;
    const renewed = await leases.renew(lease.id, lease.fencingToken, 60_000);
    expect(renewed.expiresAt.getTime()).to.be.greaterThan(lease.expiresAt.getTime() + 30_000);
  });

  it('an expired owner cannot renew, release or pass the fencing check', async () => {
    const id = await addDevice('d1');
    const stale = (await leases.acquire({ owner: owner('old'), ttlMs: 150 }))!.lease;
    await sleep(400);

    // No sweep has run: acquiring expires the overdue lease itself.
    const fresh = (await leases.acquire({ owner: owner('new'), ttlMs: 60_000 }))!.lease;
    expect(fresh.fencingToken > stale.fencingToken).to.equal(true);
    expect(await leases.isCurrent(id, stale.fencingToken)).to.equal(false);
    expect(await leases.isCurrent(id, fresh.fencingToken)).to.equal(true);

    let renewError: unknown;
    await leases.renew(stale.id, stale.fencingToken, 60_000).catch((e) => (renewError = e));
    expect(renewError).to.be.instanceOf(LeaseNotHeldError);

    // The stale owner's release is a no-op and must not free the new owner's device.
    expect(await leases.release(stale.id, stale.fencingToken)).to.equal(false);
    expect(await stateOf(id)).to.equal(DeviceState.LEASED);
    expect((await leases.getActiveLease(id))!.id).to.equal(fresh.id);
  });

  it('expireDue ends overdue leases and frees their devices', async () => {
    const a = await addDevice('a');
    const b = await addDevice('b');
    await leases.acquire({ owner: owner('short'), ttlMs: 150, udid: 'a' });
    await leases.acquire({ owner: owner('long'), ttlMs: 60_000, udid: 'b' });
    await sleep(400);
    expect(await leases.expireDue()).to.equal(1);
    expect(await leases.expireDue()).to.equal(0);
    expect(await stateOf(a)).to.equal(DeviceState.AVAILABLE);
    expect(await stateOf(b)).to.equal(DeviceState.LEASED);
    const expired = await db.deviceLease.findFirst({ where: { deviceId: a } });
    expect(expired.state).to.equal('EXPIRED');
  });

  it('leaves a device that was unplugged during its lease in DISCONNECTED', async () => {
    const id = await addDevice('d1');
    const { lease } = (await leases.acquire({ owner: owner('s1'), ttlMs: 60_000 }))!;
    await db.device.update({ where: { id }, data: { lifecycleState: DeviceState.DISCONNECTED } });
    await leases.release(lease.id, lease.fencingToken);
    expect(await stateOf(id)).to.equal(DeviceState.DISCONNECTED);
  });

  it('the database itself refuses a second active lease for one device', async () => {
    const id = await addDevice('d1');
    await leases.acquire({ owner: owner('s1'), ttlMs: 60_000 });
    let error: any;
    await db.deviceLease
      .create({
        data: {
          deviceId: id,
          ownerType: 'session',
          ownerId: 'rogue',
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
      .catch((e: unknown) => (error = e));
    expect(error?.code).to.equal('P2002');
  });
});
