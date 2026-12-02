/**
 * The booking sweep (XEN-132) against a real Postgres: a due booking becomes the booker's
 * reservation, or waits with a reason, is missed at its end, and ends with its reservation.
 * Time is moved by writing `starts_at` in the past. Skipped unless XENON_TEST_DATABASE_URL is set
 * (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon/core';
import { AuditService } from '../../src/audit/AuditService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { BookingSweeper } from '../../src/booking/BookingSweeper';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { LeaseService } from '../../src/lease/LeaseService';
import { TeamService } from '../../src/teams/TeamService';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const MIN = 60_000;
const HOUR = 60 * MIN;
const QUIET = 15 * MIN;

(TEST_DATABASE_URL ? describe : describe.skip)('Booking sweep (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let sweeper: BookingSweeper;
  let teams: TeamService;
  let sets: DeviceSetService;
  let alice: string;
  let bob: string;
  let auditSince: bigint;

  before(async () => {
    testDb = createTestDb('booking_sweeper_test');
    db = testDb.db;
    const ids: Record<string, string> = {};
    for (const name of ['alice', 'bob']) {
      const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
      await db.membership.create({
        data: { userId: user.id, organizationId: ORG, role: 'engineer' },
      });
      ids[name] = user.id;
    }
    alice = ids.alice;
    bob = ids.bob;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.webhookEndpointDelivery.deleteMany();
    await db.webhookEndpoint.deleteMany();
    await db.deviceBookingEvent.deleteMany();
    await db.deviceBooking.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.node.deleteMany({ where: { id: 'node-1' } });
    await db.devicePool.deleteMany();
    await db.team.deleteMany();
    const [last] = await db.auditEvent.findMany({ orderBy: { id: 'desc' }, take: 1 });
    auditSince = last?.id ?? BigInt(0);
    leases = new LeaseService(db, { bookingQuietMs: QUIET });
    sweeper = new BookingSweeper({ db, leases, audit: new AuditService(db) });
    teams = new TeamService(db);
    sets = new DeviceSetService(db);
    // Something must subscribe, or xenon_webhook_enqueue queues nothing.
    await db.webhookEndpoint.create({
      data: {
        organizationId: ORG,
        name: 'bookings',
        url: 'https://hooks.example.com/bookings',
        secret: 'secret',
        events: ['booking_started', 'booking_delayed', 'booking_missed'],
        createdByType: 'user',
        createdById: alice,
      },
    });
  });

  async function device(udid: string): Promise<string> {
    const d = await db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: `Phone ${udid}`,
        platform: 'android',
        sdk: '15',
        organizationId: ORG,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
    return d.id;
  }

  /** A booking of `deviceId` that started `ago` ago and ends `left` from now. */
  async function due(
    deviceId: string,
    owner: string,
    o: { ago?: number; left?: number; team?: string; note?: string } = {},
  ): Promise<string> {
    const now = Date.now();
    const b = await db.deviceBooking.create({
      data: {
        organizationId: ORG,
        deviceId,
        ownerType: 'user',
        ownerId: owner,
        teamId: o.team ?? null,
        startsAt: new Date(now - (o.ago ?? MIN)),
        endsAt: new Date(now + (o.left ?? HOUR)),
        state: 'scheduled',
        note: o.note ?? null,
      },
    });
    return b.id;
  }

  const booking = (id: string) => db.deviceBooking.findUnique({ where: { id } });
  const kinds = async (id: string) =>
    (
      await db.deviceBookingEvent.findMany({ where: { bookingId: id }, orderBy: { id: 'asc' } })
    ).map((e: any) => `${e.kind}${e.reason ? `:${e.reason}` : ''}`);
  const hooks = (event: string) =>
    db.webhookEndpointDelivery.findMany({ where: { event }, orderBy: { createdAt: 'asc' } });
  const auditOf = (action: string) =>
    db.auditEvent.findMany({ where: { action, id: { gt: auditSince } } });
  const stateOf = async (id: string) =>
    (await db.device.findUnique({ where: { id } })).lifecycleState;
  const session = (id: string) => ({ type: 'session', id });

  it('a due booking on a free device starts', async () => {
    const id = await device('a');
    const b = await due(id, alice, { note: 'checkout crash' });
    const result = await sweeper.sweepOnce();
    expect(result).to.deep.equal({ started: 1, delayed: 0, missed: 0, ended: 0 });

    const row = await booking(b);
    expect(row.state).to.equal('active');
    expect(row.delayReason).to.equal(null);
    const lease = await db.deviceLease.findUnique({ where: { id: row.leaseId } });
    expect(lease).to.include({
      state: 'ACTIVE',
      kind: 'RESERVATION',
      ownerType: 'reservation',
      ownerId: alice,
      deviceId: id,
    });
    expect(Math.abs(lease.expiresAt.getTime() - row.endsAt.getTime())).to.be.below(5_000);
    expect(await stateOf(id)).to.equal(DeviceState.RESERVED);
    const [history] = await db.$queryRawUnsafe(
      `SELECT cause, ref, reason FROM device_events
        WHERE device_id = $1 AND to_state = 'RESERVED' ORDER BY id DESC LIMIT 1`,
      id,
    );
    expect(history.cause).to.equal('reservation.created');
    expect(history.ref).to.equal(lease.id);
    expect(history.reason).to.contain(b);

    const [audit] = await auditOf('booking.start');
    expect(audit).to.include({ actorType: 'system', targetType: 'booking', targetId: b });
    const [hook] = await hooks('booking_started');
    expect(hook.payload).to.deep.include({
      bookingId: b,
      udid: 'a',
      deviceName: 'Phone a',
      platform: 'android',
      bookedBy: 'alice',
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
      state: 'active',
      reason: '',
    });
    expect(await kinds(b)).to.deep.equal(['started']);

    // A second sweep finds nothing to do.
    expect(await sweeper.sweepOnce()).to.deep.equal({
      started: 0,
      delayed: 0,
      missed: 0,
      ended: 0,
    });
  });

  it('a test still running at the start delays the slot and is never ended', async () => {
    // The device's Node cleans devices, so the test's end goes through cleanup.
    await db.node.create({
      data: { id: 'node-1', name: 'node-1', supportedCommands: ['device.cleanup'] },
    });
    const id = await device('a');
    const test = await leases.acquire({
      organizationId: ORG,
      udid: 'a',
      owner: session('s1'),
      creator: { type: 'user', id: bob },
      ttlMs: 10 * MIN,
    });
    const b = await due(id, alice);
    expect((await sweeper.sweepOnce()).delayed).to.equal(1);
    let row = await booking(b);
    expect(row).to.include({ state: 'delayed', delayReason: 'in_use', leaseId: null });
    expect((await hooks('booking_delayed')).length).to.equal(1);
    expect((await hooks('booking_delayed'))[0].payload).to.include({
      state: 'delayed',
      reason: 'in_use',
    });
    // The same reason again tells nobody anything new.
    expect((await sweeper.sweepOnce()).delayed).to.equal(0);
    expect((await hooks('booking_delayed')).length).to.equal(1);
    expect(await kinds(b)).to.deep.equal(['delayed:in_use']);
    expect((await auditOf('booking.delay')).length).to.equal(1);

    // The test keeps its device and may go on.
    await leases.renew(test!.lease.id, test!.lease.fencingToken, 10 * MIN);
    expect((await db.deviceLease.findUnique({ where: { id: test!.lease.id } })).state).to.equal(
      'ACTIVE',
    );
    await leases.release(test!.lease.id, test!.lease.fencingToken);
    expect(await stateOf(id)).to.equal(DeviceState.CLEANUP);
    // A gateway whose Node does not run device.cleanup: the round gives the device back at once.
    const cleanup = new DeviceCleanupService({
      db,
      gateway: {
        isConnected: () => true,
        supports: () => false,
        sendCommand: async () => {
          throw new Error('not sent');
        },
      } as any,
    });
    await cleanup.sweep();
    await cleanup.idle();
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);

    expect((await sweeper.sweepOnce()).started).to.equal(1);
    row = await booking(b);
    expect(row.state).to.equal('active');
    expect(row.delayReason).to.equal(null);
    expect(await kinds(b)).to.deep.equal(['delayed:in_use', 'started']);
  });

  describe('delay reasons', () => {
    it('a disconnected device is offline', async () => {
      const id = await device('a');
      await db.device.update({ where: { id }, data: { connectionState: 'DISCONNECTED' } });
      const b = await due(id, alice);
      await sweeper.sweepOnce();
      expect((await booking(b)).delayReason).to.equal('offline');
    });

    it('a device in maintenance or quarantine says so', async () => {
      const m = await device('m');
      const q = await device('q');
      await db.device.update({
        where: { id: m },
        data: { lifecycleState: DeviceState.MAINTENANCE },
      });
      await db.device.update({
        where: { id: q },
        data: { lifecycleState: DeviceState.QUARANTINED },
      });
      const bm = await due(m, alice);
      const bq = await due(q, bob);
      expect((await sweeper.sweepOnce()).delayed).to.equal(2);
      expect((await booking(bm)).delayReason).to.equal('maintenance');
      expect((await booking(bq)).delayReason).to.equal('quarantined');
    });

    it('a team at its limit is team_limit, and the reason changing is told again', async () => {
      await device('pay-1');
      const pay2 = await device('pay-2');
      const payments = await teams.create(ORG, {
        name: 'payments',
        members: [{ type: 'user', id: alice }],
        maxDevices: 1,
      });
      await sets.create(ORG, 'pool', {
        name: 'payments-phones',
        devices: ['pay-1', 'pay-2'],
        members: [{ type: 'team', id: payments.id }],
      });
      const held = await leases.reserve({
        organizationId: ORG,
        udid: 'pay-1',
        reservedBy: alice,
        reservedByType: 'user',
        ttlMs: HOUR,
      });
      expect(held!.lease.teamId).to.equal(payments.id);
      const b = await due(pay2, alice, { team: payments.id });
      await sweeper.sweepOnce();
      expect((await booking(b)).delayReason).to.equal('team_limit');

      // Now the team has room but the device went offline: a new reason, told once more.
      await leases.release(held!.lease.id, held!.lease.fencingToken);
      await db.device.update({
        where: { id: pay2 },
        data: { connectionState: 'DISCONNECTED' },
      });
      await sweeper.sweepOnce();
      expect((await booking(b)).delayReason).to.equal('offline');
      expect(await kinds(b)).to.deep.equal(['delayed:team_limit', 'delayed:offline']);
      expect((await hooks('booking_delayed')).length).to.equal(2);
    });

    it('a booker taken off the pool is not_allowed', async () => {
      const id = await device('pooled');
      await sets.create(ORG, 'pool', {
        name: 'bobs',
        devices: ['pooled'],
        members: [{ type: 'user', id: bob }],
      });
      const b = await due(id, alice);
      await sweeper.sweepOnce();
      expect((await booking(b)).delayReason).to.equal('not_allowed');
    });
  });

  it('a booking still delayed at its end is missed', async () => {
    const id = await device('a');
    await db.device.update({ where: { id }, data: { connectionState: 'DISCONNECTED' } });
    const b = await due(id, alice);
    await sweeper.sweepOnce();
    expect((await booking(b)).state).to.equal('delayed');
    await db.deviceBooking.update({
      where: { id: b },
      data: { endsAt: new Date(Date.now() - 1_000) },
    });
    expect((await sweeper.sweepOnce()).missed).to.equal(1);
    const row = await booking(b);
    expect(row.state).to.equal('missed');
    expect(row.leaseId).to.equal(null);
    const [hook] = await hooks('booking_missed');
    expect(hook.payload).to.include({ bookingId: b, state: 'missed', reason: 'offline' });
    expect((await auditOf('booking.miss')).length).to.equal(1);
    expect(await kinds(b)).to.deep.equal(['delayed:offline', 'missed:offline']);
    // Missed is final.
    await sweeper.sweepOnce();
    expect((await hooks('booking_missed')).length).to.equal(1);
  });

  it("the booker's own earlier reservation is extended, not replaced", async () => {
    const id = await device('a');
    const own = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice,
      reservedByType: 'user',
      ttlMs: 2 * HOUR,
    });
    const b = await due(id, alice, { left: HOUR });
    const before = (await db.deviceLease.findUnique({ where: { id: own!.lease.id } })).expiresAt;
    expect((await sweeper.sweepOnce()).started).to.equal(1);
    let row = await booking(b);
    expect(row).to.include({ state: 'active', leaseId: own!.lease.id });
    // Never shortened.
    const after = (await db.deviceLease.findUnique({ where: { id: own!.lease.id } })).expiresAt;
    expect(after.getTime()).to.equal(before.getTime());
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);

    // Reserved only until before the slot's end: extended to it.
    await leases.release(own!.lease.id, own!.lease.fencingToken);
    await sweeper.sweepOnce();
    const short = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice,
      reservedByType: 'user',
      ttlMs: 10 * MIN,
    });
    const b2 = await due(id, alice, { left: HOUR });
    await sweeper.sweepOnce();
    row = await booking(b2);
    expect(row).to.include({ state: 'active', leaseId: short!.lease.id });
    const extended = await db.deviceLease.findUnique({ where: { id: short!.lease.id } });
    expect(Math.abs(extended.expiresAt.getTime() - row.endsAt.getTime())).to.be.below(5_000);
  });

  it('an active booking whose reservation went away ends', async () => {
    const id = await device('a');
    const b = await due(id, alice);
    await sweeper.sweepOnce();
    const row = await booking(b);
    const lease = await db.deviceLease.findUnique({ where: { id: row.leaseId } });
    await leases.release(lease.id, lease.fencingToken, 'reservation_released');
    expect(await sweeper.sweepOnce()).to.deep.equal({
      started: 0,
      delayed: 0,
      missed: 0,
      ended: 1,
    });
    expect((await booking(b)).state).to.equal('ended');
    expect((await auditOf('booking.end')).length).to.equal(1);
    expect(await kinds(b)).to.deep.equal(['started', 'ended']);
    expect((await sweeper.sweepOnce()).ended).to.equal(0);
  });

  it('a slot right after another booking starts at its own start', async () => {
    const id = await device('a');
    // Bob's booking begins its quiet window exactly when Alice's slot ends.
    const a = await due(id, alice, { left: HOUR });
    const aRow = await booking(a);
    await db.deviceBooking.create({
      data: {
        organizationId: ORG,
        deviceId: id,
        ownerType: 'user',
        ownerId: bob,
        startsAt: new Date(aRow.endsAt.getTime() + QUIET),
        endsAt: new Date(aRow.endsAt.getTime() + QUIET + HOUR),
        state: 'scheduled',
      },
    });
    expect((await sweeper.sweepOnce()).started).to.equal(1);
    expect((await booking(a)).state).to.equal('active');
  });

  it('bookings stuck waiting do not keep a later one from starting', async () => {
    // More delayed bookings than one batch, all due before the free one.
    for (let i = 0; i < 51; i++) {
      const id = await device(`off-${i}`);
      await db.device.update({ where: { id }, data: { connectionState: 'DISCONNECTED' } });
      await due(id, alice, { ago: 10 * MIN });
    }
    const free = await due(await device('free'), bob, { ago: MIN });
    expect(await sweeper.sweepOnce()).to.include({ started: 1, delayed: 51 });
    expect((await booking(free)).state).to.equal('active');
    // Told once: the next run changes nothing.
    expect(await sweeper.sweepOnce()).to.include({ started: 0, delayed: 0 });
  });

  it('two sweeps at once start a booking once', async () => {
    const ids = [await device('a'), await device('b'), await device('c')];
    const bs = [await due(ids[0], alice), await due(ids[1], bob), await due(ids[2], alice)];
    const other = new BookingSweeper({ db, leases, audit: new AuditService(db) });
    const [x, y] = await Promise.all([sweeper.sweepOnce(), other.sweepOnce()]);
    expect(x.started + y.started).to.equal(3);
    for (const b of bs) {
      expect((await booking(b)).state).to.equal('active');
      expect(await kinds(b)).to.deep.equal(['started']);
    }
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(3);
    expect((await auditOf('booking.start')).length).to.equal(3);
    expect((await hooks('booking_started')).length).to.equal(3);
  });
});
