// packages/hub/test/reservation/ReservationManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { ReservationManager } from '../../src/reservation/ReservationManager';

describe('ReservationManager', () => {
  let manager: ReservationManager;
  let prismaStub: any;
  let clock: sinon.SinonFakeTimers;

  beforeEach(() => {
    clock = sinon.useFakeTimers(new Date('2026-04-10T12:00:00Z').getTime());
    prismaStub = {
      device: {
        findFirst: sinon.stub(),
        update: sinon.stub(),
        findMany: sinon.stub().resolves([]),
        updateMany: sinon.stub().resolves({ count: 0 }),
      },
    };
    manager = new ReservationManager(prismaStub);
  });

  afterEach(() => {
    clock.restore();
    manager.stopSweep();
  });

  it('should reserve a device with TTL', async () => {
    const device = { udid: 'dev-1', host: 'node-1', reservedBy: null, reservedUntil: null, busy: false, session_id: null };
    prismaStub.device.findFirst.resolves(device);
    prismaStub.device.update.resolves({ ...device, reservedBy: 'alice', reservedUntil: Date.now() + 3600000 });

    const result = await manager.reserve('dev-1', 'alice', '1h', 'manual testing');
    expect(result.reservedBy).to.equal('alice');
    expect(prismaStub.device.update.calledOnce).to.be.true;
  });

  it('should reject reservation if device is already reserved by another user', async () => {
    const device = { udid: 'dev-1', reservedBy: 'bob', reservedUntil: Date.now() + 3600000, busy: false };
    prismaStub.device.findFirst.resolves(device);

    try {
      await manager.reserve('dev-1', 'alice', '1h');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('already reserved');
    }
  });

  it('should reject reservation if device is busy with a session', async () => {
    const device = { udid: 'dev-1', reservedBy: null, busy: true, session_id: 'sess-123' };
    prismaStub.device.findFirst.resolves(device);

    try {
      await manager.reserve('dev-1', 'alice', '1h');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('busy');
    }
  });

  it('should release a reservation', async () => {
    const device = { udid: 'dev-1', reservedBy: 'alice', reservedUntil: Date.now() + 3600000 };
    prismaStub.device.findFirst.resolves(device);
    prismaStub.device.update.resolves({ ...device, reservedBy: null, reservedUntil: null });

    await manager.release('dev-1');
    expect(prismaStub.device.update.calledOnce).to.be.true;
    const updateArg = prismaStub.device.update.firstCall.args[0];
    expect(updateArg.data.reservedBy).to.be.null;
    expect(updateArg.data.reservedUntil).to.be.null;
  });

  it('should list all active reservations', async () => {
    const reserved = [
      { udid: 'dev-1', reservedBy: 'alice', reservedUntil: Date.now() + 3600000 },
      { udid: 'dev-2', reservedBy: 'bob', reservedUntil: Date.now() + 7200000 },
    ];
    prismaStub.device.findMany.resolves(reserved);

    const list = await manager.listReservations();
    expect(list).to.have.length(2);
  });

  it('should parse duration strings correctly', () => {
    expect(manager.parseDuration('1h')).to.equal(3600000);
    expect(manager.parseDuration('2h')).to.equal(7200000);
    expect(manager.parseDuration('4h')).to.equal(14400000);
    expect(manager.parseDuration('8h')).to.equal(28800000);
    expect(manager.parseDuration(7200000 as any)).to.equal(7200000);
  });

  it('should auto-expire reservations past TTL', async () => {
    prismaStub.device.updateMany.resolves({ count: 2 });

    const expired = await manager.sweepExpired();
    expect(expired).to.equal(2);
    expect(prismaStub.device.updateMany.calledOnce).to.be.true;
  });
});
