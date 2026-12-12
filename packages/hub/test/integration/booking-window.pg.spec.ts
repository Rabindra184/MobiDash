/**
 * The quiet window of a booking (XEN-132) in every grant path, against a real Postgres: from
 * `starts_at − quiet` the device is granted to no one but the booker's sweep, and nothing known
 * to last (a reservation, an SDK lease) may be made or extended into it. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { BookedError, LeaseService } from '../../src/lease/LeaseService';
import { SdkLeaseError, SdkLeaseService } from '../../src/lease/SdkLeaseService';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const MIN = 60_000;
const HOUR = 60 * MIN;
const QUIET = 15 * MIN;

const ALICE = { type: 'user', id: 'alice' };
const BOB = { type: 'user', id: 'bob' };

async function failure(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a failure');
}

(TEST_DATABASE_URL ? describe : describe.skip)('Booking quiet window (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;

  before(() => {
    testDb = createTestDb('booking_window_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.deviceBookingEvent.deleteMany();
    await db.deviceBooking.deleteMany();
    await db.sdkLease.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    leases = new LeaseService(db, { bookingQuietMs: QUIET });
  });

  async function device(
    udid: string,
    extra: { host?: string; deviceType?: string } = {},
  ): Promise<string> {
    const d = await db.device.create({
      data: {
        udid,
        host: extra.host ?? 'mac-1',
        nodeId: 'node-1',
        name: `Phone ${udid}`,
        platform: 'android',
        sdk: '15',
        organizationId: ORG,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
        ...(extra.deviceType && { deviceType: extra.deviceType }),
      },
    });
    return d.id;
  }

  /** A scheduled booking of `deviceId` by `owner` starting `startIn` from now, an hour long. */
  async function book(
    deviceId: string,
    owner: { type: string; id: string },
    startIn: number,
    length = HOUR,
  ): Promise<string> {
    const startsAt = new Date(Date.now() + startIn);
    const b = await db.deviceBooking.create({
      data: {
        organizationId: ORG,
        deviceId,
        ownerType: owner.type,
        ownerId: owner.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + length),
        state: 'scheduled',
      },
    });
    return b.id;
  }

  const session = (id: string) => ({ type: 'session', id });
  const stateOf = async (id: string) =>
    (await db.device.findUnique({ where: { id } })).lifecycleState;

  it("a session is not granted a device in someone's quiet window", async () => {
    const id = await device('a');
    await book(id, ALICE, 10 * MIN);
    const request = { organizationId: ORG, udid: 'a', ttlMs: MIN };
    expect(await leases.acquire({ ...request, owner: session('s1'), creator: BOB })).to.equal(null);
    // The booker's own CI cannot make their slot late either.
    expect(await leases.acquire({ ...request, owner: session('s2'), creator: ALICE })).to.equal(
      null,
    );
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
  });

  it("the booker's session on their own reservation is granted inside the window", async () => {
    const id = await device('a');
    await device('b');
    await book(id, ALICE, 10 * MIN);
    const reserved = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: ALICE.id,
      reservedByType: ALICE.type,
      ttlMs: HOUR,
    });
    expect(reserved!.device.id).to.equal(id);
    const granted = await leases.acquire({
      organizationId: ORG,
      udid: 'a',
      owner: session('s1'),
      creator: ALICE,
      reservedBy: ALICE.id,
      ttlMs: MIN,
    });
    expect(granted!.device.id).to.equal(id);
  });

  it('a session is granted another matching device before one booked soon', async () => {
    const booked = await device('a');
    const free = await device('b');
    // An hour ahead: outside the window, but soon.
    await book(booked, ALICE, HOUR);
    const first = await leases.acquire({
      organizationId: ORG,
      owner: session('s1'),
      creator: BOB,
      ttlMs: MIN,
    });
    expect(first!.device.id).to.equal(free);
    // Only the booked one is free now: it is granted (an hour is past the window).
    const second = await leases.acquire({
      organizationId: ORG,
      owner: session('s2'),
      creator: BOB,
      ttlMs: MIN,
    });
    expect(second!.device.id).to.equal(booked);
  });

  it('an SDK lease may not be granted into a window', async () => {
    const id = await device('a');
    await book(id, ALICE, HOUR);
    const group = (holdMs: number) =>
      leases.acquireGroup({
        organizationId: ORG,
        ttlMs: MIN,
        holdMs,
        members: [{ owner: session('g1'), creator: BOB, udid: 'a' }],
      });
    const long = await group(2 * HOUR);
    expect(long.granted).to.equal(null);
    const short = await group(30 * MIN);
    expect(short.granted![0].device.id).to.equal(id);
  });

  it("an SDK lease's duration is the horizon it is granted with", async () => {
    const id = await device('a');
    await book(id, ALICE, HOUR);
    const sdk = new SdkLeaseService({ db, leases, queue: new SessionQueue(db) });
    try {
      const me = { orgId: ORG, actor: { type: 'user' as const, id: 'bob' } };
      const long = await failure(
        sdk.create(me, { filters: { platform: 'android', udid: 'a' }, durationMs: 2 * HOUR }),
      );
      expect(long).to.be.instanceOf(SdkLeaseError);
      expect((long as SdkLeaseError).code).to.equal('all_matching_busy');
      const short = await sdk.create(me, {
        filters: { platform: 'android', udid: 'a' },
        durationMs: 30 * MIN,
      });
      expect(short.status).to.equal('granted');
    } finally {
      sdk.stop();
    }
  });

  it("a plain reservation may not reach into someone's window", async () => {
    const id = await device('a');
    await book(id, ALICE, HOUR);
    const manager = new ReservationManager(leases, db);
    const refused = await failure(manager.reserve(ORG, 'a', BOB.id, 2 * HOUR, 'x', BOB.type));
    expect(refused.message).to.contain('booked');
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
    const short = await manager.reserve(ORG, 'a', BOB.id, 30 * MIN, 'x', BOB.type);
    expect(short.reservedBy).to.equal(BOB.id);
    await manager.release(ORG, 'a', BOB.id);
    // Released into cleanup; no Node here to clean it, so hand it back by hand.
    await db.device.update({
      where: { id },
      data: { lifecycleState: DeviceState.AVAILABLE, cleanupId: null },
    });
    // The booker may hold their own device across their own slot.
    const own = await manager.reserve(ORG, 'a', ALICE.id, 2 * HOUR, 'x', ALICE.type);
    expect(own.reservedBy).to.equal(ALICE.id);
  });

  it('LeaseService.reserve throws BookedError naming the slot only when a booking blocks', async () => {
    const id = await device('a');
    await book(id, ALICE, HOUR);
    const err = await failure(
      leases.reserve({
        organizationId: ORG,
        udid: 'a',
        reservedBy: BOB.id,
        reservedByType: BOB.type,
        ttlMs: 2 * HOUR,
      }),
    );
    expect(err).to.be.instanceOf(BookedError);
    expect((err as BookedError).deviceId).to.equal(id);
    const [b] = await db.deviceBooking.findMany();
    expect((err as BookedError).startsAt.getTime()).to.equal(b.startsAt.getTime());
    // A device that is busy for another reason keeps the plain null.
    await db.device.update({ where: { id }, data: { connectionState: 'DISCONNECTED' } });
    expect(
      await leases.reserve({
        organizationId: ORG,
        udid: 'a',
        reservedBy: BOB.id,
        reservedByType: BOB.type,
        ttlMs: 2 * HOUR,
      }),
    ).to.equal(null);
  });

  it('the sweep reserving for its own booking is not blocked by it', async () => {
    const id = await device('a');
    // Booked by someone the reservation does not name: only ignoreBookingId lets it through.
    const bookingId = await book(id, ALICE, 5 * MIN);
    const request = { organizationId: ORG, deviceId: id, reservedBy: BOB.id, ttlMs: HOUR };
    expect(await failure(leases.reserve(request))).to.be.instanceOf(BookedError);
    const r = await leases.reserve({ ...request, ignoreBookingId: bookingId });
    expect(r!.device.id).to.equal(id);
  });

  it('extending a reservation into a window is refused', async () => {
    const id = await device('a');
    const manager = new ReservationManager(leases, db);
    const first = await manager.reserve(ORG, 'a', BOB.id, 30 * MIN, 'x', BOB.type);
    await book(id, ALICE, HOUR);
    const refused = await failure(manager.reserve(ORG, 'a', BOB.id, 2 * HOUR, 'x', BOB.type));
    expect(refused.message).to.contain('booked');
    const [still] = await manager.listReservations(ORG);
    expect(still.reservedUntil).to.equal(first.reservedUntil);
  });

  it('extending an SDK lease into a window is refused', async () => {
    const id = await device('a');
    const sdk = new SdkLeaseService({ db, leases, queue: new SessionQueue(db) });
    try {
      const me = { orgId: ORG, actor: { type: 'user' as const, id: 'bob' } };
      const answer = (await sdk.create(me, {
        filters: { platform: 'android', udid: 'a' },
        durationMs: 30 * MIN,
      })) as any;
      expect(answer.status).to.equal('granted');
      const { leaseId, leaseToken } = answer.body;
      await book(id, ALICE, HOUR);
      const refused = await failure(sdk.extend(ORG, leaseId, leaseToken, 2 * HOUR));
      expect(refused).to.be.instanceOf(SdkLeaseError);
      expect((refused as SdkLeaseError).status).to.equal(409);
      expect((refused as SdkLeaseError).code).to.equal('booked');
      const row = await db.sdkLease.findUnique({ where: { id: leaseId } });
      expect(row.endsAt.getTime() - Date.now()).to.be.below(31 * MIN);
      // A heartbeat still renews, never past the lease's own end.
      const beat = await sdk.heartbeat(ORG, leaseId, leaseToken);
      expect(beat.expiresAt as number).to.be.at.most(row.endsAt.getTime());
      const [held] = await leases.listGroup(ORG, leaseId);
      expect(held.lease.expiresAt.getTime()).to.be.at.most(row.endsAt.getTime());
    } finally {
      sdk.stop();
    }
  });

  it("extending an SDK lease into its creator's own window is refused too", async () => {
    const id = await device('a');
    const sdk = new SdkLeaseService({ db, leases, queue: new SessionQueue(db) });
    try {
      const me = { orgId: ORG, actor: { type: 'user' as const, id: ALICE.id } };
      const answer = (await sdk.create(me, {
        filters: { platform: 'android', udid: 'a' },
        durationMs: 30 * MIN,
      })) as any;
      expect(answer.status).to.equal('granted');
      const { leaseId, leaseToken } = answer.body;
      // The sweep can take over a reservation at the slot, never an SDK lease.
      await book(id, ALICE, HOUR);
      const refused = await failure(sdk.extend(ORG, leaseId, leaseToken, 2 * HOUR));
      expect(refused).to.be.instanceOf(SdkLeaseError);
      expect((refused as SdkLeaseError).status).to.equal(409);
      expect((refused as SdkLeaseError).code).to.equal('booked');
      // Short of the window it still extends.
      const ok = await sdk.extend(ORG, leaseId, leaseToken, 40 * MIN);
      expect(ok.expiresAt - Date.now()).to.be.above(39 * MIN);
    } finally {
      sdk.stop();
    }
  });

  it('a running session keeps renewing inside a window', async () => {
    const id = await device('a');
    const granted = await leases.acquire({
      organizationId: ORG,
      udid: 'a',
      owner: session('s1'),
      creator: BOB,
      ttlMs: MIN,
    });
    const bookingId = await book(id, ALICE, 2 * HOUR);
    await db.deviceBooking.update({
      where: { id: bookingId },
      data: { startsAt: new Date(Date.now() + 5 * MIN) },
    });
    const renewed = await leases.renew(granted!.lease.id, granted!.lease.fencingToken, HOUR);
    expect(renewed.expiresAt.getTime() - Date.now()).to.be.above(59 * MIN);
  });

  it('reserve by deviceId takes that row, not a twin', async () => {
    // Emulators: the duplicate-identity rule leaves both rows grantable.
    await device('twin', { host: 'mac-1', deviceType: 'emulator' });
    const second = await device('twin', { host: 'mac-2', deviceType: 'emulator' });
    const r = await leases.reserve({
      organizationId: ORG,
      deviceId: second,
      reservedBy: BOB.id,
      reservedByType: BOB.type,
      ttlMs: HOUR,
    });
    expect(r!.device.id).to.equal(second);
    expect(r!.device.host).to.equal('mac-2');
  });

  it("onReserved runs in the grant's transaction", async () => {
    const id = await device('a');
    let saw: string | null = null;
    const err = await failure(
      leases.reserve({
        organizationId: ORG,
        deviceId: id,
        reservedBy: BOB.id,
        ttlMs: HOUR,
        onReserved: async (tx, r) => {
          const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(
            `SELECT count(*)::int AS n FROM device_leases WHERE id = $1`,
            r.lease.id,
          );
          saw = row.n === 1 ? r.lease.id : null;
          throw new Error('marking the booking failed');
        },
      }),
    );
    expect(err.message).to.equal('marking the booking failed');
    expect(saw).to.be.a('string');
    expect(await db.deviceLease.count()).to.equal(0);
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
  });

  it('a booking committed while reserve waits for the device row refuses the reservation', async () => {
    const id = await device('a');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => (locked = resolve));
    // What BookingService.create does: lock the device row, insert the booking, commit.
    const booking = db.$transaction(
      async (tx: any) => {
        await tx.$queryRawUnsafe(`SELECT id FROM "Device" WHERE id = $1 FOR UPDATE`, id);
        await tx.deviceBooking.create({
          data: {
            organizationId: ORG,
            deviceId: id,
            ownerType: ALICE.type,
            ownerId: ALICE.id,
            startsAt: new Date(Date.now() + HOUR),
            endsAt: new Date(Date.now() + 2 * HOUR),
            state: 'scheduled',
          },
        });
        locked();
        await gate;
      },
      { timeout: 30_000 },
    );
    await lockHeld;
    const reserving = leases
      .reserve({
        organizationId: ORG,
        udid: 'a',
        reservedBy: BOB.id,
        reservedByType: BOB.type,
        ttlMs: 2 * HOUR,
      })
      .then(
        (r) => r,
        (err) => err,
      );
    try {
      // Commit only once reserve is waiting for the row lock. The query's text is cut at
      // track_activity_query_size, so it is matched by its start.
      for (let i = 0; ; i++) {
        const [w] = await db.$queryRawUnsafe(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT d.id, d.udid%'`,
        );
        if (w.n > 0) break;
        if (i > 200) throw new Error('reserve never waited for the row lock');
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
      await booking;
    }
    const outcome = await reserving;
    expect(outcome).to.be.instanceOf(BookedError);
    expect(await db.deviceLease.count()).to.equal(0);
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
  });

  it('a unique violation thrown by onReserved surfaces instead of reading as a lost race', async () => {
    const id = await device('a');
    const err = await failure(
      leases.reserve({
        organizationId: ORG,
        deviceId: id,
        reservedBy: BOB.id,
        ttlMs: HOUR,
        onReserved: async (tx, r) => {
          // A real 23505: the lease's own primary key again.
          await tx.$queryRawUnsafe(
            `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                                        organization_id, expires_at)
             SELECT id, device_id, kind, state, owner_type, owner_id, organization_id, expires_at
               FROM device_leases WHERE id = $1`,
            r.lease.id,
          );
        },
      }),
    );
    expect(err.message).to.match(/23505|unique/i);
    expect(await db.deviceLease.count()).to.equal(0);
    expect(await stateOf(id)).to.equal(DeviceState.AVAILABLE);
  });

  it("a requester's own reserved device wins over a free one, booked soon or not", async () => {
    const mine = await device('a');
    await device('b');
    // Bob reserves it short of Alice's window, so it is his until then.
    const r = await leases.reserve({
      organizationId: ORG,
      udid: 'a',
      reservedBy: BOB.id,
      reservedByType: BOB.type,
      ttlMs: 30 * MIN,
    });
    expect(r!.device.id).to.equal(mine);
    await book(mine, ALICE, HOUR);
    const granted = await leases.acquire({
      organizationId: ORG,
      owner: session('s1'),
      creator: BOB,
      reservedBy: BOB.id,
      ttlMs: MIN,
    });
    expect(granted!.device.id).to.equal(mine);
  });

  it('bookingBlocks names the first other-owner booking a horizon reaches', async () => {
    const id = await device('a');
    await book(id, ALICE, HOUR);
    expect(await leases.bookingBlocks(ORG, id, 30 * MIN, BOB)).to.equal(null);
    const blocked = await leases.bookingBlocks(ORG, id, 2 * HOUR, BOB);
    expect(blocked).to.be.instanceOf(Date);
    expect(await leases.bookingBlocks(ORG, id, 2 * HOUR, ALICE)).to.equal(null);
    // No owner: the booker's own booking blocks as well.
    expect(await leases.bookingBlocks(ORG, id, 2 * HOUR, null)).to.be.instanceOf(Date);
    expect(await leases.bookingBlocks('org_elsewhere', id, 2 * HOUR, BOB)).to.equal(null);
  });
});
