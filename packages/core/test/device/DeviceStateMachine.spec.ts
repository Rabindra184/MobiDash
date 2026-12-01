import { expect } from 'chai';
import {
  ConnectionEvent as CE,
  ConnectionState as C,
  DeviceEvent as E,
  DeviceState as S,
  InvalidDeviceTransitionError,
  LEASABLE_STATES,
  OWNED_STATES,
  canTransition,
  connectionTransition,
  isLeasable,
  reportedConnectionEvent,
  transition,
} from '../../src/device/DeviceStateMachine';

describe('DeviceStateMachine', () => {
  const allowed: [S, E, S][] = [
    [S.DISCOVERED, E.REGISTER, S.REGISTERED],
    [S.REGISTERED, E.READY, S.AVAILABLE],
    [S.AVAILABLE, E.RESERVE, S.RESERVED],
    [S.AVAILABLE, E.LEASE, S.LEASED],
    [S.RESERVED, E.LEASE, S.LEASED],
    [S.LEASED, E.START_EXECUTION, S.EXECUTING],
    [S.RESERVED, E.RELEASE, S.AVAILABLE],
    [S.LEASED, E.RELEASE, S.CLEANUP],
    [S.EXECUTING, E.RELEASE, S.CLEANUP],
    [S.CLEANUP, E.CLEANUP_SUCCEEDED, S.AVAILABLE],
    [S.CLEANUP, E.CLEANUP_FAILED, S.QUARANTINED],
    [S.AVAILABLE, E.CLEANUP_REQUIRED, S.CLEANUP],
    [S.RESERVED, E.CLEANUP_REQUIRED, S.CLEANUP],
    [S.AVAILABLE, E.QUARANTINE, S.QUARANTINED],
    [S.CLEANUP, E.QUARANTINE, S.QUARANTINED],
    [S.QUARANTINED, E.UNQUARANTINE, S.AVAILABLE],
    [S.AVAILABLE, E.ENTER_MAINTENANCE, S.MAINTENANCE],
    [S.QUARANTINED, E.ENTER_MAINTENANCE, S.MAINTENANCE],
    [S.MAINTENANCE, E.EXIT_MAINTENANCE, S.AVAILABLE],
  ];

  for (const [state, event, next] of allowed) {
    it(`${state} + ${event} -> ${next}`, () => {
      expect(canTransition(state, event)).to.equal(true);
      expect(transition(state, event)).to.equal(next);
    });
  }

  const rejected: [S, E][] = [
    [S.DISCOVERED, E.LEASE],
    [S.LEASED, E.LEASE],
    [S.EXECUTING, E.LEASE],
    [S.QUARANTINED, E.LEASE],
    [S.MAINTENANCE, E.LEASE],
    [S.CLEANUP, E.LEASE],
    [S.AVAILABLE, E.RELEASE],
    [S.AVAILABLE, E.START_EXECUTION],
    [S.EXECUTING, E.ENTER_MAINTENANCE],
    [S.LEASED, E.QUARANTINE],
    [S.AVAILABLE, E.READY],
    [S.QUARANTINED, E.READY],
    [S.LEASED, E.ENTER_MAINTENANCE],
    [S.RESERVED, E.ENTER_MAINTENANCE],
    [S.CLEANUP, E.ENTER_MAINTENANCE],
    [S.RESERVED, E.QUARANTINE],
    [S.LEASED, E.CLEANUP_REQUIRED],
    [S.QUARANTINED, E.CLEANUP_REQUIRED],
  ];

  for (const [state, event] of rejected) {
    it(`rejects ${event} in ${state}`, () => {
      expect(canTransition(state, event)).to.equal(false);
      expect(() => transition(state, event)).to.throw(InvalidDeviceTransitionError);
    });
  }

  it('only AVAILABLE and RESERVED devices can be leased', () => {
    expect([...LEASABLE_STATES].sort()).to.deep.equal([S.AVAILABLE, S.RESERVED].sort());
  });

  it('a full session returns the device to AVAILABLE', () => {
    const path = [E.LEASE, E.START_EXECUTION, E.RELEASE, E.CLEANUP_SUCCEEDED];
    expect(path.reduce(transition, S.AVAILABLE)).to.equal(S.AVAILABLE);
  });

  it('has no connection states in the operational machine', () => {
    expect(Object.values(S)).to.not.include('DISCONNECTED');
    expect(Object.values(S)).to.not.include('RECOVERING');
    expect(OWNED_STATES).to.deep.equal([S.RESERVED, S.LEASED, S.EXECUTING]);
  });

  describe('connection state', () => {
    it('follows the latest report from any state', () => {
      for (const state of Object.values(C)) {
        expect(connectionTransition(state, CE.REPORTED_READY)).to.equal(C.CONNECTED);
        expect(connectionTransition(state, CE.REPORTED_NOT_READY)).to.equal(C.NOT_READY);
        expect(connectionTransition(state, CE.LOST)).to.equal(C.DISCONNECTED);
      }
    });

    it('maps an inventory readiness flag to its event', () => {
      expect(reportedConnectionEvent(true)).to.equal(CE.REPORTED_READY);
      expect(reportedConnectionEvent(false)).to.equal(CE.REPORTED_NOT_READY);
    });
  });

  describe('isLeasable', () => {
    it('needs both a connected device and a leasable operational state', () => {
      expect(isLeasable(C.CONNECTED, S.AVAILABLE)).to.equal(true);
      expect(isLeasable(C.CONNECTED, S.RESERVED)).to.equal(true);
      expect(isLeasable(C.NOT_READY, S.AVAILABLE)).to.equal(false);
      expect(isLeasable(C.DISCONNECTED, S.AVAILABLE)).to.equal(false);
      expect(isLeasable(C.CONNECTED, S.LEASED)).to.equal(false);
      expect(isLeasable(C.CONNECTED, S.CLEANUP)).to.equal(false);
      expect(isLeasable(C.CONNECTED, S.MAINTENANCE)).to.equal(false);
    });
  });

  it('every state has a way out', () => {
    for (const state of Object.values(S)) {
      const exits = Object.values(E).filter((event) => canTransition(state, event));
      expect(exits, state).to.not.be.empty;
    }
  });
});
