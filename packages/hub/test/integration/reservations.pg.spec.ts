/**
 * Reservations as leases, against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is
 * set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { DeviceState } from '@xenon/core';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { createReservationRouter } from '../../src/routers/reservation.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type { AllocatedSession } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const ANDROID = { platformName: 'Android' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Reservations (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let leases: LeaseService;
  let reservations: ReservationManager;
  let sessions: LeasedSessionService;

  async function addDevice(udid: string): Promise<string> {
    const device = await db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        platform: 'android',
        sdk: '14',
        lifecycleState: DeviceState.AVAILABLE,
      },
    });
    return device.id;
  }

  const stateOf = async (udid: string): Promise<string> =>
    (await db.device.findFirst({ where: { udid } })).lifecycleState;

  const failure = (promise: Promise<unknown>): Promise<string> =>
    promise.then(
      () => 'did not throw',
      (err) => err.message,
    );

  before(() => {
    testDb = createTestDb('reservation_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    leases = new LeaseService(db);
    reservations = new ReservationManager(leases, db);
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      // The Node always accepts: these tests are about ownership, not delivery.
      gateway: { sendCommand: async () => ({}) },
    });
  });

  it('holds a reserved device out of the general pool', async () => {
    await addDevice('a');
    const reservation = await reservations.reserve(ORG, 'a', 'alice', '1h', 'debugging login');
    expect(reservation).to.include({
      udid: 'a',
      reservedBy: 'alice',
      reservationReason: 'debugging login',
    });
    expect(reservation.reservedUntil).to.be.closeTo(Date.now() + 3_600_000, 10_000);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    expect((await sessions.create(ME, ANDROID)).status).to.equal('QUEUED');
    expect(
      (await sessions.create(ME, { ...ANDROID, 'xenon:reservedBy': 'mallory' })).status,
    ).to.equal('QUEUED');
    expect(await reservations.listReservations(ORG)).to.have.length(1);
  });

  it('lets the holder run sessions, returning the device to RESERVED between them', async () => {
    await addDevice('a');
    await addDevice('free');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const mine = { ...ANDROID, 'xenon:reservedBy': 'alice' };

    // Their reserved device is preferred over a free one.
    const first = (await sessions.create(ME, mine)) as AllocatedSession;
    expect(first.device.udid).to.equal('a');
    expect(await stateOf('a')).to.equal(DeviceState.LEASED);

    await sessions.end(first.sessionId, ORG);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);

    const second = (await sessions.create(ME, mine)) as AllocatedSession;
    expect(second.device.udid).to.equal('a');
    expect(BigInt(second.fencingToken) > BigInt(first.fencingToken)).to.equal(true);
    // A third request of theirs falls through to the general pool.
    expect(((await sessions.create(ME, mine)) as AllocatedSession).device.udid).to.equal('free');
  });

  it('releasing a reservation returns the device to everyone and serves the queue', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const waiting = await sessions.create(ME, ANDROID);
    await reservations.release(ORG, 'a', 'alice');
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    await sessions.dispatch();
    expect((await sessions.get(waiting.sessionId, ORG))!.status).to.equal('ALLOCATED');
    expect(await reservations.listReservations(ORG)).to.have.length(0);
  });

  it('an idle reservation that runs out frees the device', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', 150);
    await sleep(350);
    expect(await reservations.sweepExpired()).to.equal(1);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    expect(await reservations.listReservations(ORG)).to.have.length(0);
  });

  it('a reservation that runs out mid-session does not interrupt the session', async () => {
    const id = await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', 200);
    const session = (await sessions.create(ME, {
      ...ANDROID,
      'xenon:reservedBy': 'alice',
    })) as AllocatedSession;
    await sleep(400);
    await reservations.sweepExpired();
    expect(await stateOf('a')).to.equal(DeviceState.LEASED);
    expect(await leases.isCurrent(id, BigInt(session.fencingToken))).to.equal(true);

    await sessions.end(session.sessionId, ORG);
    expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
  });

  it('refuses a device that is in use, unknown, or reserved by someone else', async () => {
    await addDevice('a');
    await addDevice('b');
    await sessions.create(ME, { ...ANDROID, 'appium:udid': 'a' });
    expect(await failure(reservations.reserve(ORG, 'a', 'alice', '1h'))).to.equal(
      'Device a is busy (leased). Cannot reserve.',
    );
    expect(await failure(reservations.reserve(ORG, 'zzz', 'alice', '1h'))).to.equal(
      'Device not found: zzz',
    );

    await reservations.reserve(ORG, 'b', 'bob', '1h');
    expect(await failure(reservations.reserve(ORG, 'b', 'alice', '1h'))).to.match(
      /already reserved by bob until/,
    );
    expect(await failure(reservations.release(ORG, 'a', 'alice'))).to.equal(
      'Device a is not reserved',
    );
  });

  it('the same owner reserving again extends it and can change the reason', async () => {
    await addDevice('a');
    const first = await reservations.reserve(ORG, 'a', 'alice', 60_000, 'first');
    const again = await reservations.reserve(ORG, 'a', 'alice', '2h', 'second');
    expect(again.reservedUntil).to.be.greaterThan(first.reservedUntil + 3_600_000);
    expect(again.reservationReason).to.equal('second');
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
  });

  it('gives a device to exactly one of several people reserving it at once', async () => {
    await addDevice('a');
    const users = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];
    const results = await Promise.all(
      users.map((user) =>
        reservations.reserve(ORG, 'a', user, '1h').then(
          () => 'won',
          (e) => e.message,
        ),
      ),
    );
    expect(results.filter((r) => r === 'won')).to.have.length(1);
    const winner = users[results.indexOf('won')];
    for (const message of results.filter((r) => r !== 'won')) {
      expect(message).to.include(`already reserved by ${winner}`);
    }
    expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(1);
  });

  it("does not reserve, release or list another organisation's device", async () => {
    const ORG_B = 'org_b';
    await db.organization.upsert({
      where: { id: ORG_B },
      create: { id: ORG_B, name: 'Org B', slug: 'org-b' },
      update: {},
    });
    await addDevice('a');
    expect(await failure(reservations.reserve(ORG_B, 'a', 'bob', '1h'))).to.equal(
      'Device not found: a',
    );
    expect(await db.deviceLease.count()).to.equal(0);

    // Reserved in its own organisation, it is still "not found" (never "busy") to another.
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    expect(await failure(reservations.reserve(ORG_B, 'a', 'bob', '1h'))).to.equal(
      'Device not found: a',
    );
    expect(await failure(reservations.release(ORG_B, 'a', 'bob'))).to.equal('Device not found: a');
    expect(await reservations.listReservations(ORG_B)).to.deep.equal([]);
    expect(await reservations.listReservations(ORG)).to.have.length(1);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
  });

  it('a reserved device that was unplugged comes back RESERVED', async () => {
    await addDevice('a');
    await reservations.reserve(ORG, 'a', 'alice', '1h');
    const registry = new DeviceRegistry(db);
    const node = { id: 'node-1', name: 'mac-1' };
    await registry.reconcile(node, []);
    expect(await stateOf('a')).to.equal(DeviceState.DISCONNECTED);
    await registry.reconcile(node, [
      { udid: 'a', platform: 'android', os_version: '14', ready: true },
    ]);
    expect(await stateOf('a')).to.equal(DeviceState.RESERVED);
    expect((await sessions.create(ME, ANDROID)).status).to.equal('QUEUED');
  });

  it('keeps the REST contract of /xenon/api/reservation', async () => {
    await addDevice('a');
    const app = express();
    app.use(express.json());
    // The Hub's auth middleware sets the caller; here it is always the default organisation.
    app.use((req, _res, next) => {
      req.principal = {
        orgId: ORG,
        actor: { type: 'user', id: 'tester' },
        role: 'org_admin',
        platformAdmin: false,
        scopes: 'all',
        via: 'key',
      };
      next();
    });
    app.use('/xenon/api/reservation', createReservationRouter(reservations));

    await request(app)
      .post('/xenon/api/reservation/a/reserve')
      .send({ reservedBy: 'alice' })
      .expect(400);
    await request(app)
      .post('/xenon/api/reservation/a/reserve')
      .send({ reservedBy: 'alice', duration: '3 days' })
      .expect(400);
    const reserved = await request(app)
      .post('/xenon/api/reservation/a/reserve')
      .send({ reservedBy: 'alice', duration: '1h', reason: 'demo' })
      .expect(200);
    expect(reserved.body.reservation).to.include({
      udid: 'a',
      reservedBy: 'alice',
      reservationReason: 'demo',
    });
    expect(Date.parse(reserved.body.reservation.expiresAt)).to.equal(
      reserved.body.reservation.reservedUntil,
    );

    await request(app)
      .post('/xenon/api/reservation/a/reserve')
      .send({ reservedBy: 'bob', duration: '1h' })
      .expect(409);
    await request(app)
      .post('/xenon/api/reservation/zzz/reserve')
      .send({ reservedBy: 'bob', duration: '1h' })
      .expect(404);

    const list = await request(app).get('/xenon/api/reservation').expect(200);
    expect(list.body.reservations).to.have.length(1);
    expect(list.body.reservations[0]).to.include({
      udid: 'a',
      host: 'mac-1',
      platform: 'android',
      reservedBy: 'alice',
    });
    // Expiry is set on the database clock, so allow for skew against this process.
    expect(list.body.reservations[0].remainingMs).to.be.closeTo(3_600_000, 60_000);

    await request(app).post('/xenon/api/reservation/a/release').expect(200);
    await request(app).post('/xenon/api/reservation/a/release').expect(400);
    await request(app).post('/xenon/api/reservation/zzz/release').expect(404);
  });
});
