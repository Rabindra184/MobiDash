import { expect } from 'chai';
import {
  DeviceEvent as E,
  DeviceState as S,
  InvalidDeviceTransitionError,
  LEASABLE_STATES,
  OWNED_STATES,
  canTransition,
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
    [S.RECOVERING, E.CLEANUP_REQUIRED, S.CLEANUP],
    [S.EXECUTING, E.DISCONNECT, S.DISCONNECTED],
    [S.AVAILABLE, E.DISCONNECT, S.DISCONNECTED],
    [S.DISCONNECTED, E.RECONNECT, S.RECOVERING],
    [S.RECOVERING, E.READY, S.AVAILABLE],
    [S.RECOVERING, E.RECOVERY_FAILED, S.QUARANTINED],
    [S.AVAILABLE, E.QUARANTINE, S.QUARANTINED],
    [S.QUARANTINED, E.UNQUARANTINE, S.RECOVERING],
    [S.AVAILABLE, E.ENTER_MAINTENANCE, S.MAINTENANCE],
    [S.QUARANTINED, E.ENTER_MAINTENANCE, S.MAINTENANCE],
    [S.MAINTENANCE, E.EXIT_MAINTENANCE, S.RECOVERING],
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
    [S.DISCONNECTED, E.LEASE],
    [S.CLEANUP, E.LEASE],
    [S.AVAILABLE, E.RELEASE],
    [S.AVAILABLE, E.START_EXECUTION],
    [S.EXECUTING, E.ENTER_MAINTENANCE],
    [S.LEASED, E.QUARANTINE],
    [S.DISCONNECTED, E.READY],
    [S.QUARANTINED, E.READY],
    [S.QUARANTINED, E.DISCONNECT],
    [S.MAINTENANCE, E.DISCONNECT],
    [S.AVAILABLE, E.CLEANUP_REQUIRED],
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

  it('an unplug mid-session needs recovery before the device is available again', () => {
    const path = [E.LEASE, E.START_EXECUTION, E.DISCONNECT, E.RECONNECT, E.READY];
    expect(path.reduce(transition, S.AVAILABLE)).to.equal(S.AVAILABLE);
    expect(OWNED_STATES).to.not.include(S.DISCONNECTED);
  });

  it('every state has a way out', () => {
    for (const state of Object.values(S)) {
      const exits = Object.values(E).filter((event) => canTransition(state, event));
      expect(exits, state).to.not.be.empty;
    }
  });
});
