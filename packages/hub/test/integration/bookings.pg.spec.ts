/**
 * Device bookings (XEN-132): making, reading and cancelling a slot before it starts, against a
 * real Postgres, plus the quiet-window SQL fragment run against real rows. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { AuditService } from '../../src/audit/AuditService';
import type { Principal } from '../../src/auth/principal';
import { BOOTSTRAP_PRINCIPAL, DEFAULT_ORG_ID } from '../../src/auth/principal';
import { BookingError, BookingService } from '../../src/booking/BookingService';
import { bookedAheadSql } from '../../src/booking/window';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { LeaseService } from '../../src/lease/LeaseService';
import { SdkLeaseService } from '../../src/lease/SdkLeaseService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER_ORG = 'org_bookings_other';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const QUIET = 15 * MIN;

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
    ...extra,
  };
}

async function refusal(p: Promise<unknown>): Promise<BookingError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof BookingError) return err;
    throw err;
  }
  throw new Error('expected a BookingError');
}

(TEST_DATABASE_URL ? describe : describe.skip)('Device bookings (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let bookings: BookingService;
  let teams: TeamService;
  let sets: DeviceSetService;
  let alice: Principal;
  let bob: Principal;
  let carol: Principal;
  let admin: Principal;
  /** The leases the injected releaseLease was asked to end. */
  let released: string[];
  let auditSince: bigint;

  before(async () => {
    testDb = createTestDb('bookings_test');
    db = testDb.db;
    await db.organization.create({
      data: { id: OTHER_ORG, name: 'Other', slug: 'bookings-other' },
    });
    const ids: Record<string, string> = {};
    for (const [name, role] of [
      ['alice', 'engineer'],
      ['bob', 'engineer'],
      ['carol', 'engineer'],
      ['admin', 'org_admin'],
    ] as const) {
      const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
      await db.membership.create({ data: { userId: user.id, organizationId: ORG, role } });
      ids[name] = user.id;
    }
    alice = principal(ids.alice);
    bob = principal(ids.bob);
    carol = principal(ids.carol);
    admin = principal(ids.admin, { role: 'org_admin' });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function device(udid: string, orgId = ORG): Promise<string> {
    const d = await db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: `Phone ${udid}`,
        platform: 'android',
        sdk: '15',
        organizationId: orgId,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
    return d.id;
  }

  beforeEach(async () => {
    await db.deviceBookingEvent.deleteMany();
    await db.deviceBooking.deleteMany();
    await db.sdkLease.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.devicePool.deleteMany();
    await db.team.deleteMany();
    // Audit records are append-only: count only what this test writes.
    const [last] = await db.auditEvent.findMany({ orderBy: { id: 'desc' }, take: 1 });
    auditSince = last?.id ?? BigInt(0);
    leases = new LeaseService(db);
    teams = new TeamService(db);
    sets = new DeviceSetService(db);
    released = [];
    bookings = new BookingService({
      db,
      visibility: new TeamVisibility(db),
      audit: new AuditService(db),
      quietMs: QUIET,
      // What the router wires to ReservationManager: end exactly that reservation.
      releaseLease: async (_orgId, leaseId) => {
        released.push(leaseId);
        const lease = await db.deviceLease.findUnique({ where: { id: leaseId } });
        await leases.release(lease.id, lease.fencingToken, 'reservation_released');
      },
    });
  });

  /** A slot `startIn` from now lasting `length`. */
  const slot = (startIn: number, length = HOUR) => {
    const startsAt = Date.now() + startIn;
    return { startsAt, endsAt: startsAt + length };
  };

  const auditCount = (action: string, outcome = 'success') =>
    db.auditEvent.count({ where: { action, outcome, id: { gt: auditSince } } });

  it('books a free device for a later slot', async () => {
    const id = await device('a');
    const s = slot(2 * HOUR);
    const { booking, warnings } = await bookings.create(alice, {
      deviceId: id,
      ...s,
      note: 'checkout crash',
    });
    expect(warnings).to.deep.equal([]);
    expect(booking).to.include({
      deviceId: id,
      udid: 'a',
      host: 'mac-1',
      deviceName: 'Phone a',
      platform: 'android',
      ownerType: 'user',
      ownerId: alice.actor.id,
      ownerName: 'alice',
      teamId: null,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      state: 'scheduled',
      delayReason: null,
      note: 'checkout crash',
      leaseId: null,
    });
    expect(await auditCount('booking.create')).to.equal(1);
    const events = await db.deviceBookingEvent.findMany({ where: { bookingId: booking.id } });
    expect(events.map((e: any) => e.kind)).to.deep.equal(['created']);
    expect(events[0].organizationId).to.equal(ORG);
    // Nothing about the device changed: a booking is not a lease.
    expect(await db.deviceLease.count()).to.equal(0);
    expect((await db.device.findUnique({ where: { id } })).lifecycleState).to.equal(
      DeviceState.AVAILABLE,
    );
  });

  it('refuses bad slots', async () => {
    const id = await device('a');
    const start = Date.now() + DAY;
    const bad = [
      { startsAt: start, endsAt: start },
      { startsAt: start, endsAt: start - HOUR },
      { startsAt: start, endsAt: start + 14 * MIN },
      { startsAt: start, endsAt: start + 8 * HOUR + MIN },
      { startsAt: Date.now() + 14 * DAY + MIN, endsAt: Date.now() + 14 * DAY + 2 * HOUR },
      { startsAt: Date.now() - 2 * HOUR, endsAt: Date.now() - HOUR },
      { startsAt: Date.now() - 10 * MIN, endsAt: Date.now() + HOUR },
      { startsAt: 'tomorrow', endsAt: start + HOUR },
      { startsAt: start, endsAt: start + HOUR, note: 'x'.repeat(201) },
    ];
    for (const input of bad) {
      const err = await refusal(bookings.create(alice, { deviceId: id, ...input }));
      expect(err.status, JSON.stringify(input)).to.equal(400);
      expect(err.code).to.equal('bad_request');
    }
    expect(await db.deviceBooking.count()).to.equal(0);
    // The limits themselves are fine.
    await bookings.create(alice, { deviceId: id, startsAt: start, endsAt: start + 15 * MIN });
    await bookings.create(alice, {
      deviceId: id,
      startsAt: start + HOUR,
      endsAt: start + 9 * HOUR,
    });
  });

  it("hides another organisation's and a team-hidden device", async () => {
    const other = await device('elsewhere', OTHER_ORG);
    const hidden = await device('hidden');
    const payments = await teams.create(ORG, {
      name: 'payments',
      members: [{ type: 'user', id: carol.actor.id }],
    });
    await sets.create(ORG, 'pool', {
      name: 'payments-phones',
      devices: ['hidden'],
      members: [{ type: 'team', id: payments.id }],
    });
    for (const deviceId of [other, hidden, 'no-such-device']) {
      const err = await refusal(bookings.create(alice, { deviceId, ...slot(DAY) }));
      expect(err.status, deviceId).to.equal(404);
      expect(err.code).to.equal('not_found');
    }
    // A member of the team may book it.
    await bookings.create(carol, { deviceId: hidden, ...slot(DAY) });
  });

  it('refuses a pooled device the caller is not in', async () => {
    const id = await device('pooled');
    await sets.create(ORG, 'pool', {
      name: 'bobs',
      devices: ['pooled'],
      members: [{ type: 'user', id: bob.actor.id }],
    });
    const err = await refusal(bookings.create(alice, { deviceId: id, ...slot(DAY) }));
    expect(err.status).to.equal(403);
    expect(err.code).to.equal('not_allowed');
    // Seeing every device is not being on the pool.
    expect((await refusal(bookings.create(admin, { deviceId: id, ...slot(DAY) }))).status).to.equal(
      403,
    );
    await bookings.create(bob, { deviceId: id, ...slot(DAY) });
    // Naming a team the caller is not in is refused like xenon:team.
    const t = await teams.create(ORG, { name: 'others', members: [] });
    const named = await refusal(
      bookings.create(bob, { deviceId: id, ...slot(2 * DAY), team: t.id }),
    );
    expect(named.status).to.equal(403);
    const unknown = await refusal(
      bookings.create(bob, { deviceId: id, ...slot(2 * DAY), team: 'no-such-team' }),
    );
    expect(unknown.status).to.equal(400);
  });

  it('refuses overlap including the quiet window', async () => {
    const id = await device('a');
    const day = Math.ceil((Date.now() + DAY) / DAY) * DAY;
    const at = (h: number, m = 0) => day + h * HOUR + m * MIN;
    await bookings.create(alice, { deviceId: id, startsAt: at(10), endsAt: at(11) });
    // B's window opens at 10:55, inside A.
    const err = await refusal(
      bookings.create(bob, { deviceId: id, startsAt: at(11, 10), endsAt: at(12) }),
    );
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('overlaps_booking');
    // Back to back is refused for the quiet window; the message says so, and whose it is.
    expect(err.message).to.equal(
      'the slot overlaps another booking; a slot must start at least 15 minutes after the ' +
        'previous booking ends',
    );
    expect(err.extra).to.include({ own: false, quietMinutes: 15 });
    // Before A: A's own window opens at 09:45, so a slot ending 09:50 overlaps it.
    expect(
      (await refusal(bookings.create(bob, { deviceId: id, startsAt: at(9), endsAt: at(9, 50) })))
        .code,
    ).to.equal('overlaps_booking');
    await bookings.create(bob, { deviceId: id, startsAt: at(11, 15), endsAt: at(12) });
    // The same person may not overlap their own booking either.
    const own = await refusal(
      bookings.create(alice, { deviceId: id, startsAt: at(10, 30), endsAt: at(13) }),
    );
    expect(own.code).to.equal('overlaps_booking');
    expect(own.message).to.match(/^you have booked that device then; /);
    expect(own.extra).to.include({ own: true });
    // Another device is another calendar.
    await bookings.create(alice, { deviceId: await device('b'), startsAt: at(10), endsAt: at(11) });
  });

  it('a cancelled booking frees its slot', async () => {
    const id = await device('a');
    const s = slot(DAY);
    const { booking } = await bookings.create(alice, { deviceId: id, ...s });
    await bookings.cancel(alice, booking.id);
    await bookings.create(bob, { deviceId: id, ...s });
  });

  it('concurrent overlapping bookings: one wins', async () => {
    const id = await device('a');
    const s = slot(DAY);
    const results = await Promise.allSettled([
      bookings.create(alice, { deviceId: id, ...s }),
      bookings.create(bob, {
        deviceId: id,
        startsAt: s.startsAt + 30 * MIN,
        endsAt: s.endsAt + HOUR,
      }),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(won).to.have.length(1);
    expect(lost).to.have.length(1);
    expect(lost[0].reason).to.be.instanceOf(BookingError);
    expect(lost[0].reason.code).to.equal('overlaps_booking');
    expect(await db.deviceBooking.count()).to.equal(1);
  });

  it('a slot starting within the window on a device in use is busy', async () => {
    const id = await device('a');
    const lease = await leases.acquire({
      organizationId: ORG,
      udid: 'a',
      owner: { type: 'session', id: 's1' },
      ttlMs: HOUR,
    });
    expect(lease).to.not.equal(null);
    const err = await refusal(bookings.create(alice, { deviceId: id, ...slot(10 * MIN) }));
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('busy');
    // A later slot does not care what the device does now.
    await bookings.create(alice, { deviceId: id, ...slot(2 * HOUR) });

    // Disconnected is not grantable either.
    const off = await device('off');
    await db.device.update({ where: { id: off }, data: { connectionState: 'DISCONNECTED' } });
    expect(
      (await refusal(bookings.create(alice, { deviceId: off, ...slot(5 * MIN) }))).code,
    ).to.equal('busy');
    // A free device may be booked to start now.
    const free = await device('free');
    await bookings.create(alice, { deviceId: free, ...slot(MIN) });
  });

  it("the booker's own reservation does not make a slot in the window busy", async () => {
    const id = await device('a');
    await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice.actor.id,
      reservedByType: 'user',
      ttlMs: 3 * HOUR,
    });
    await bookings.create(alice, { deviceId: id, ...slot(5 * MIN) });
  });

  it('a known-end hold reaching the window refuses the booking', async () => {
    const reserved = await device('r');
    await leases.reserve({
      organizationId: ORG,
      udid: 'r',
      reservedBy: bob.actor.id,
      reservedByType: 'user',
      ttlMs: 3 * HOUR,
    });
    const err = await refusal(bookings.create(alice, { deviceId: reserved, ...slot(2 * HOUR) }));
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('booked');
    // After the reservation's end (and the window) it is fine.
    await bookings.create(alice, { deviceId: reserved, ...slot(3 * HOUR + QUIET + MIN) });
    // The holder may book their own device.
    await bookings.create(bob, { deviceId: reserved, ...slot(HOUR, 30 * MIN) });

    // An SDK lease: its row is renewed by heartbeats, but the lease itself ends at ends_at.
    const sdkDevice = await device('s');
    const sdk = new SdkLeaseService({ db, leases, queue: new SessionQueue(db) });
    await sdk.create(bob, { filters: { platform: 'android', udid: 's' }, durationMs: 3 * HOUR });
    expect(await db.sdkLease.count({ where: { state: 'GRANTED' } })).to.equal(1);
    await db.$executeRawUnsafe(
      `UPDATE device_leases SET expires_at = (now() AT TIME ZONE 'utc') + interval '90 seconds'
        WHERE device_id = $1 AND owner_type = 'sdk_lease'`,
      sdkDevice,
    );
    const sdkErr = await refusal(
      bookings.create(alice, { deviceId: sdkDevice, ...slot(2 * HOUR) }),
    );
    expect(sdkErr.code).to.equal('booked');
    // Their own SDK lease refuses the holder too: the sweep can take over a plain reservation
    // of theirs, never an SDK lease.
    expect(
      (await refusal(bookings.create(bob, { deviceId: sdkDevice, ...slot(2 * HOUR) }))).code,
    ).to.equal('booked');
    // After the SDK lease's end (and the window) it is fine.
    await bookings.create(bob, { deviceId: sdkDevice, ...slot(3 * HOUR + QUIET + MIN) });
  });

  it('refuses a booking that could never start because it must name a team', async () => {
    const id = await device('both-1');
    const payments = await teams.create(ORG, {
      name: 'payments',
      members: [{ type: 'user', id: carol.actor.id }],
      maxDevices: 2,
    });
    const search = await teams.create(ORG, {
      name: 'search',
      members: [{ type: 'user', id: carol.actor.id }],
    });
    await sets.create(ORG, 'pool', {
      name: 'shared-phones',
      devices: ['both-1'],
      members: [
        { type: 'team', id: payments.id },
        { type: 'team', id: search.id },
      ],
    });
    const err = await refusal(bookings.create(carol, { deviceId: id, ...slot(DAY) }));
    expect(err.status).to.equal(400);
    expect(err.code).to.equal('bad_request');
    expect(err.message).to.contain('name one with team');
    const { booking } = await bookings.create(carol, {
      deviceId: id,
      ...slot(DAY),
      team: 'search',
    });
    expect(booking.teamId).to.equal(search.id);
    // Without a limit on either team, nothing needs naming.
    await db.team.update({ where: { id: payments.id }, data: { maxDevices: null } });
    await bookings.create(carol, { deviceId: id, ...slot(2 * DAY) });
  });

  it('caps upcoming bookings', async () => {
    const id = await device('a');
    for (let i = 0; i < 10; i++) {
      await bookings.create(alice, { deviceId: id, ...slot(DAY + i * HOUR, 15 * MIN) });
    }
    const err = await refusal(
      bookings.create(alice, { deviceId: await device('b'), ...slot(2 * DAY) }),
    );
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('too_many_bookings');
    // A cancelled one no longer counts; someone else is not capped by alice's.
    const [first] = await bookings.list(alice, { from: Date.now(), to: Date.now() + 3 * DAY });
    await bookings.cancel(alice, first.id);
    await bookings.create(alice, { deviceId: await device('c'), ...slot(2 * DAY) });
    await bookings.create(bob, { deviceId: await device('d'), ...slot(2 * DAY) });
  });

  it('warns, does not refuse, a team at its limit', async () => {
    await device('pay-1');
    const pay2 = await device('pay-2');
    const payments = await teams.create(ORG, {
      name: 'payments',
      members: [{ type: 'user', id: carol.actor.id }],
      maxDevices: 1,
    });
    await sets.create(ORG, 'pool', {
      name: 'payments-phones',
      devices: ['pay-1', 'pay-2'],
      members: [{ type: 'team', id: payments.id }],
    });
    const before = await bookings.create(carol, { deviceId: pay2, ...slot(DAY) });
    expect(before.warnings).to.deep.equal([]);
    const held = await leases.reserve({
      organizationId: ORG,
      udid: 'pay-1',
      reservedBy: carol.actor.id,
      reservedByType: 'user',
      ttlMs: HOUR,
    });
    expect(held!.lease.teamId).to.equal(payments.id);
    const { booking, warnings } = await bookings.create(carol, {
      deviceId: pay2,
      ...slot(2 * DAY),
      team: 'payments',
    });
    expect(warnings).to.deep.equal(['team_limit']);
    expect(booking.teamId).to.equal(payments.id);
  });

  it('the bootstrap key cannot book', async () => {
    const id = await device('a');
    const err = await refusal(bookings.create(BOOTSTRAP_PRINCIPAL, { deviceId: id, ...slot(DAY) }));
    expect(err.status).to.equal(403);
    expect(err.code).to.equal('not_allowed');
    // Nor can a viewer.
    const viewer = principal(alice.actor.id, { role: 'viewer' });
    expect(
      (await refusal(bookings.create(viewer, { deviceId: id, ...slot(DAY) }))).status,
    ).to.equal(403);
  });

  it('cancel', async () => {
    const id = await device('a');
    const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
    const other = await refusal(bookings.cancel(bob, booking.id));
    expect(other.status).to.equal(403);
    expect(other.code).to.equal('not_allowed');

    const cancelled = await bookings.cancel(alice, booking.id);
    expect(cancelled.state).to.equal('cancelled');
    expect(await auditCount('booking.cancel')).to.equal(1);
    const kinds = (
      await db.deviceBookingEvent.findMany({
        where: { bookingId: booking.id },
        orderBy: { id: 'asc' },
      })
    ).map((e: any) => e.kind);
    expect(kinds).to.deep.equal(['created', 'cancelled']);

    const again = await refusal(bookings.cancel(alice, booking.id));
    expect(again.status).to.equal(409);
    expect(again.code).to.equal('bad_state');

    // devices:maintain may cancel anyone's.
    const { booking: bobs } = await bookings.create(bob, { deviceId: id, ...slot(2 * DAY) });
    expect((await bookings.cancel(admin, bobs.id)).state).to.equal('cancelled');

    // Another organisation's booking is not found.
    const elsewhere = principal(alice.actor.id, { orgId: OTHER_ORG, role: 'org_admin' });
    const { booking: third } = await bookings.create(alice, { deviceId: id, ...slot(3 * DAY) });
    expect((await refusal(bookings.cancel(elsewhere, third.id))).status).to.equal(404);
    expect((await refusal(bookings.cancel(alice, 'no-such-booking'))).status).to.equal(404);
  });

  it('cancelling an active booking releases exactly its reservation', async () => {
    const id = await device('a');
    const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
    // What the sweep does at the slot's start (Task 4), by hand.
    const held = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice.actor.id,
      reservedByType: 'user',
      ttlMs: HOUR,
    });
    await db.deviceBooking.update({
      where: { id: booking.id },
      data: { state: 'active', leaseId: held!.lease.id },
    });
    const cancelled = await bookings.cancel(alice, booking.id);
    expect(cancelled.state).to.equal('cancelled');
    expect(released).to.deep.equal([held!.lease.id]);
    expect((await db.deviceLease.findUnique({ where: { id: held!.lease.id } })).state).to.equal(
      'RELEASED',
    );
    expect((await db.device.findUnique({ where: { id } })).lifecycleState).to.not.equal(
      DeviceState.RESERVED,
    );
  });

  it("cancelling an active booking keeps the booker's own longer reservation", async () => {
    const id = await device('a');
    const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
    // The booker had reserved the device past the slot's end; the sweep reused that reservation.
    const held = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice.actor.id,
      reservedByType: 'user',
      ttlMs: 2 * DAY,
    });
    await db.deviceBooking.update({
      where: { id: booking.id },
      data: { state: 'active', leaseId: held!.lease.id },
    });
    const cancelled = await bookings.cancel(alice, booking.id);
    expect(cancelled.state).to.equal('cancelled');
    expect(released).to.deep.equal([]);
    expect((await db.deviceLease.findUnique({ where: { id: held!.lease.id } })).state).to.equal(
      'ACTIVE',
    );
  });

  it('a booking the sweep starts during a cancel still gives its lease back', async () => {
    const id = await device('a');
    const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
    let started: string | null = null;
    const real = new TeamVisibility(db);
    // The visibility check runs between cancel's read and its update: start the booking there,
    // as the sweep would, once.
    const racing: any = {
      deviceHidden: async (p: Principal, udid: string) => {
        if (!started) {
          const held = await leases.reserve({
            organizationId: ORG,
            udid: 'a',
            reservedBy: alice.actor.id,
            reservedByType: 'user',
            ttlMs: HOUR,
          });
          started = held!.lease.id;
          await db.deviceBooking.update({
            where: { id: booking.id },
            data: { state: 'active', leaseId: started },
          });
        }
        return real.deviceHidden(p, udid);
      },
      hiddenDeviceIds: (p: Principal) => real.hiddenDeviceIds(p),
    };
    const raced = new BookingService({
      db,
      visibility: racing,
      quietMs: QUIET,
      releaseLease: async (_orgId, leaseId) => {
        released.push(leaseId);
        const lease = await db.deviceLease.findUnique({ where: { id: leaseId } });
        await leases.release(lease.id, lease.fencingToken, 'reservation_released');
      },
    });
    // An admin, so the visibility check runs (the booker's own skip it).
    expect((await raced.cancel(admin, booking.id)).state).to.equal('cancelled');
    expect(released).to.deep.equal([started]);
    expect((await db.deviceLease.findUnique({ where: { id: started! } })).state).to.equal(
      'RELEASED',
    );
  });

  it('a sweep that ends the booking once its lease is released does not make the cancel a 409', async () => {
    const id = await device('a');
    const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
    const held = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: alice.actor.id,
      reservedByType: 'user',
      ttlMs: HOUR,
    });
    await db.deviceBooking.update({
      where: { id: booking.id },
      data: { state: 'active', leaseId: held!.lease.id },
    });
    const raced = new BookingService({
      db,
      visibility: new TeamVisibility(db),
      quietMs: QUIET,
      // The lease goes, and the sweep notices before cancel writes its own end.
      releaseLease: async (_orgId, leaseId) => {
        released.push(leaseId);
        const lease = await db.deviceLease.findUnique({ where: { id: leaseId } });
        await leases.release(lease.id, lease.fencingToken, 'reservation_released');
        await db.deviceBooking.update({ where: { id: booking.id }, data: { state: 'ended' } });
      },
    });
    const answer = await raced.cancel(alice, booking.id);
    expect(answer.state).to.equal('ended');
    expect(released).to.deep.equal([held!.lease.id]);
  });

  it('a finished booking cannot be cancelled', async () => {
    const id = await device('a');
    for (const state of ['ended', 'missed']) {
      const { booking } = await bookings.create(alice, { deviceId: id, ...slot(DAY) });
      await db.deviceBooking.update({ where: { id: booking.id }, data: { state } });
      expect((await refusal(bookings.cancel(alice, booking.id))).code).to.equal('bad_state');
    }
  });

  it('list', async () => {
    const a = await device('a');
    const hidden = await device('hidden');
    const payments = await teams.create(ORG, {
      name: 'payments',
      members: [{ type: 'user', id: carol.actor.id }],
    });
    await sets.create(ORG, 'pool', {
      name: 'payments-phones',
      devices: ['hidden'],
      members: [{ type: 'team', id: payments.id }],
    });
    const { booking: soon } = await bookings.create(alice, { deviceId: a, ...slot(DAY) });
    const { booking: later } = await bookings.create(bob, { deviceId: a, ...slot(5 * DAY) });
    const { booking: carols } = await bookings.create(carol, { deviceId: hidden, ...slot(DAY) });

    const ids = (bs: { id: string }[]) => bs.map((b) => b.id).sort();
    const now = Date.now();
    // Overlapping the range, not only starting in it.
    expect(
      ids(await bookings.list(alice, { from: soon.startsAt + MIN, to: soon.startsAt + 2 * MIN })),
    ).to.deep.equal([soon.id]);
    expect(ids(await bookings.list(alice, { from: now, to: now + 10 * DAY }))).to.deep.equal(
      [soon.id, later.id].sort(),
    );
    expect(
      ids(await bookings.list(alice, { from: now, to: now + 10 * DAY, mine: true })),
    ).to.deep.equal([soon.id]);
    expect(
      ids(await bookings.list(admin, { from: now, to: now + 10 * DAY, deviceId: hidden })),
    ).to.deep.equal([carols.id]);
    // The hidden device's booking is listed for its team and admins only.
    expect(ids(await bookings.list(carol, { from: now, to: now + 2 * DAY }))).to.deep.equal(
      [soon.id, carols.id].sort(),
    );
    expect((await bookings.list(admin, { from: now, to: now + 2 * DAY })).length).to.equal(2);
    // Ordered by start.
    const all = await bookings.list(admin, { from: now, to: now + 10 * DAY });
    expect(all.map((b) => b.startsAt)).to.deep.equal([...all.map((b) => b.startsAt)].sort());

    const tooWide = await refusal(bookings.list(alice, { from: now, to: now + 31 * DAY + 1 }));
    expect(tooWide.status).to.equal(400);
    expect((await refusal(bookings.list(alice, { from: now, to: now }))).status).to.equal(400);
    expect((await refusal(bookings.list(alice, { from: NaN, to: now }))).status).to.equal(400);
  });

  it('get', async () => {
    const hidden = await device('hidden');
    const payments = await teams.create(ORG, {
      name: 'payments',
      members: [{ type: 'user', id: carol.actor.id }],
    });
    await sets.create(ORG, 'pool', {
      name: 'payments-phones',
      devices: ['hidden'],
      members: [{ type: 'team', id: payments.id }],
    });
    const { booking } = await bookings.create(carol, { deviceId: hidden, ...slot(DAY) });
    expect((await bookings.get(carol, booking.id)).id).to.equal(booking.id);
    expect((await bookings.get(admin, booking.id)).ownerName).to.equal('carol');
    expect((await refusal(bookings.get(alice, booking.id))).status).to.equal(404);
    const elsewhere = principal(carol.actor.id, { orgId: OTHER_ORG, role: 'org_admin' });
    expect((await refusal(bookings.get(elsewhere, booking.id))).status).to.equal(404);
    // The booker keeps seeing their own after leaving the team.
    await db.teamMember.deleteMany({ where: { teamId: payments.id } });
    expect((await bookings.get(carol, booking.id)).id).to.equal(booking.id);
  });

  it('nextBookings names the first open booking per device within the horizon', async () => {
    const a = await device('a');
    const b = await device('b');
    const c = await device('c');
    const { booking: first } = await bookings.create(alice, { deviceId: a, ...slot(2 * HOUR) });
    await bookings.create(bob, { deviceId: a, ...slot(5 * HOUR) });
    await bookings.create(bob, { deviceId: b, ...slot(2 * DAY) });
    const { booking: gone } = await bookings.create(bob, { deviceId: c, ...slot(HOUR) });
    await bookings.cancel(bob, gone.id);
    const next = await bookings.nextBookings(ORG, [a, b, c], DAY);
    expect([...next.keys()]).to.deep.equal([a]);
    expect(next.get(a)).to.deep.equal({
      id: first.id,
      startsAt: first.startsAt,
      endsAt: first.endsAt,
      bookedBy: 'alice',
    });
    expect((await bookings.nextBookings(OTHER_ORG, [a], DAY)).size).to.equal(0);
    expect((await bookings.nextBookings(ORG, [], DAY)).size).to.equal(0);
  });

  describe('bookedAheadSql against real rows', () => {
    const ahead = async (
      deviceId: string,
      horizonMs: number,
      quietMs: number,
      except?: Principal,
    ): Promise<boolean> => {
      const sql = except
        ? bookedAheadSql({
            device: '$1',
            horizonMs: '$2',
            quietMs: '$3',
            exceptOwnerType: '$4',
            exceptOwnerId: '$5',
          })
        : bookedAheadSql({ device: '$1', horizonMs: '$2', quietMs: '$3' });
      const args: unknown[] = [deviceId, horizonMs, quietMs];
      if (except) args.push(except.actor.type, except.actor.id);
      const [row] = await db.$queryRawUnsafe(`SELECT ${sql} AS b`, ...args);
      return row.b;
    };

    it('matches only another owner’s open booking whose window opens within the horizon', async () => {
      const id = await device('a');
      const { booking } = await bookings.create(alice, { deviceId: id, ...slot(HOUR) });
      // Window opens at +45 min.
      expect(await ahead(id, 50 * MIN, QUIET)).to.equal(true);
      expect(await ahead(id, 50 * MIN, QUIET, bob)).to.equal(true);
      expect(await ahead(id, 50 * MIN, QUIET, alice)).to.equal(false);
      // Beyond the horizon.
      expect(await ahead(id, 40 * MIN, QUIET)).to.equal(false);
      // No quiet window: only the slot itself.
      expect(await ahead(id, 59 * MIN, 0)).to.equal(false);
      expect(await ahead(id, 61 * MIN, 0)).to.equal(true);
      // Another device is not matched.
      expect(await ahead(await device('b'), DAY, QUIET)).to.equal(false);
      await bookings.cancel(alice, booking.id);
      expect(await ahead(id, DAY, QUIET)).to.equal(false);
    });
  });
});
