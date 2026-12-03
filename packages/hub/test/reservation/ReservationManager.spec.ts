// packages/hub/test/reservation/ReservationManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { ReservationManager } from '../../src/reservation/ReservationManager';

/** Any organisation: the manager passes the caller's through to every lookup. */
const ORG = 'org_b';
const UNTIL = new Date('2026-04-10T14:00:00Z');
const SINCE = new Date('2026-04-10T12:00:00Z');

function held(ownerId: string, note: string | null = null) {
  return {
    lease: { id: 'lease-1', fencingToken: 7n, ownerId, expiresAt: UNTIL, acquiredAt: SINCE, note },
    device: {
      id: 'd-1',
      udid: 'dev-1',
      host: 'node-1',
      name: 'Pixel',
      platform: 'android',
      sdk: '14',
    },
  };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'did not throw',
    (err) => err.message,
  );
}

describe('ReservationManager', () => {
  let manager: ReservationManager;
  let leases: any;
  let prisma: any;

  beforeEach(() => {
    leases = {
      listActive: sinon.stub().resolves([]),
      reserve: sinon.stub().resolves(null),
      renew: sinon.stub(),
      bookingBlocks: sinon.stub().resolves(null),
      annotate: sinon.stub().resolves(),
      release: sinon.stub().resolves(true),
      expireDue: sinon.stub().resolves(0),
    };
    prisma = { device: { findFirst: sinon.stub().resolves(null) } };
    manager = new ReservationManager(leases, prisma);
  });

  afterEach(() => manager.stopSweep());

  it('should reserve a device with TTL', async () => {
    leases.reserve.resolves(held('alice', 'debugging'));
    const reservation = await manager.reserve(ORG, 'dev-1', 'alice', '2h', 'debugging');
    expect(leases.reserve.firstCall.args[0]).to.deep.equal({
      organizationId: ORG,
      udid: 'dev-1',
      reservedBy: 'alice',
      ttlMs: 2 * 60 * 60 * 1000,
      note: 'debugging',
    });
    expect(reservation).to.deep.equal({
      udid: 'dev-1',
      host: 'node-1',
      name: 'Pixel',
      platform: 'android',
      reservedBy: 'alice',
      reservedUntil: UNTIL.getTime(),
      reservationReason: 'debugging',
      version: '14',
      reservedAt: SINCE.getTime(),
      reservedByName: null,
    });
  });

  it('should reject reservation if device is already reserved by another user', async () => {
    leases.listActive.resolves([held('bob')]);
    const message = await failure(manager.reserve(ORG, 'dev-1', 'alice', '1h'));
    expect(message).to.include('already reserved by bob until 2026-04-10T14:00:00.000Z');
    expect(leases.reserve.called).to.equal(false);
  });

  it('should extend the reservation when the same user reserves again', async () => {
    leases.listActive.resolves([held('alice', 'old reason')]);
    leases.renew.resolves({ ...held('alice', 'old reason').lease });
    const reservation = await manager.reserve(ORG, 'dev-1', 'alice', 60_000, 'new reason');
    expect(leases.renew.firstCall.args).to.deep.equal(['lease-1', 7n, 60_000]);
    expect(leases.annotate.firstCall.args).to.deep.equal(['lease-1', 7n, 'new reason']);
    expect(reservation.reservationReason).to.equal('new reason');
    expect(leases.reserve.called).to.equal(false);
  });

  it('should reject reservation if device is busy with a session', async () => {
    prisma.device.findFirst.resolves({ udid: 'dev-1', lifecycleState: 'LEASED' });
    const message = await failure(manager.reserve(ORG, 'dev-1', 'alice', '1h'));
    expect(message).to.equal('Device dev-1 is busy (leased). Cannot reserve.');
  });

  it('should report an unknown device', async () => {
    expect(await failure(manager.reserve(ORG, 'nope', 'alice', '1h'))).to.equal(
      'Device not found: nope',
    );
    expect(await failure(manager.release(ORG, 'nope', 'alice'))).to.equal('Device not found: nope');
    // The device lookup is in the caller's organisation: another one's udid is "not found".
    for (const call of prisma.device.findFirst.getCalls()) {
      expect(call.args[0].where).to.deep.equal({ udid: 'nope', organizationId: ORG });
    }
    expect(leases.listActive.alwaysCalledWith(ORG)).to.equal(true);
  });

  it('should report who won when two users reserve at the same moment', async () => {
    prisma.device.findFirst.resolves({ udid: 'dev-1', lifecycleState: 'RESERVED' });
    leases.listActive
      .onFirstCall()
      .resolves([])
      .onSecondCall()
      .resolves([held('bob')]);
    const message = await failure(manager.reserve(ORG, 'dev-1', 'alice', '1h'));
    expect(message).to.include('already reserved by bob');
  });

  it('should release a reservation', async () => {
    leases.listActive.resolves([held('alice')]);
    await manager.release(ORG, 'dev-1', 'alice');
    expect(leases.release.firstCall.args).to.deep.equal(['lease-1', 7n, 'reservation_released']);
  });

  it('should refuse to release a device that is not reserved', async () => {
    prisma.device.findFirst.resolves({ udid: 'dev-1' });
    expect(await failure(manager.release(ORG, 'dev-1', 'alice'))).to.equal(
      'Device dev-1 is not reserved',
    );
  });

  it('should list all active reservations', async () => {
    leases.listActive.resolves([held('alice', 'why'), held('bob')]);
    const list = await manager.listReservations(ORG);
    // Plain reservations only: an SDK lease's (owner type sdk_lease) is no reservation here.
    expect(leases.listActive.firstCall.args).to.deep.equal([
      ORG,
      'RESERVATION',
      undefined,
      'reservation',
    ]);
    expect(list.map((r) => [r.reservedBy, r.reservationReason])).to.deep.equal([
      ['alice', 'why'],
      ['bob', null],
    ]);
  });

  it('lists when each reservation began and the device version, and names the bootstrap key', async () => {
    leases.listActive.resolves([held('bootstrap')]);
    const [r] = await manager.listReservations(ORG);
    expect(r).to.include({
      reservedAt: SINCE.getTime(),
      reservedUntil: UNTIL.getTime(),
      version: '14',
      reservedByName: 'Bootstrap key',
    });
  });

  it('still lists when the names cannot be read', async () => {
    leases.listActive.resolves([held('alice')]);
    prisma.$queryRawUnsafe = sinon.stub().rejects(new Error('db down'));
    const [r] = await manager.listReservations(ORG);
    expect([r.reservedBy, r.reservedByName]).to.deep.equal(['alice', null]);
  });

  it('should parse duration strings correctly', () => {
    expect(manager.parseDuration('1h')).to.equal(3_600_000);
    expect(manager.parseDuration('8h')).to.equal(28_800_000);
    expect(manager.parseDuration(5000)).to.equal(5000);
    expect(() => manager.parseDuration('3d')).to.throw('Invalid duration');
    expect(() => manager.parseDuration(0)).to.throw('Invalid duration');
  });

  it('should auto-expire reservations past TTL', async () => {
    leases.expireDue.resolves(2);
    expect(await manager.sweepExpired()).to.equal(2);
  });
});
