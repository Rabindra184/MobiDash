/**
 * Device state machines. Pure: no I/O, no clock. Callers persist the returned state in the same
 * transaction as whatever caused the event (see LeaseService in @xenon-device-management/hub).
 *
 * A device has two independent states (docs/spec/device-lifecycle.md):
 * - its operational (lifecycle) state, `DeviceState`: what it is doing and who it is set aside for;
 * - its connection state, `ConnectionState`: whether its Node can reach it and use it right now.
 * Unplugging a leased phone changes the second, never the first: it is still LEASED, just
 * unreachable. Only a device that is both CONNECTED and in a leasable state is ever handed out.
 */

export enum DeviceState {
  DISCOVERED = 'DISCOVERED',
  REGISTERED = 'REGISTERED',
  AVAILABLE = 'AVAILABLE',
  RESERVED = 'RESERVED',
  LEASED = 'LEASED',
  EXECUTING = 'EXECUTING',
  CLEANUP = 'CLEANUP',
  MAINTENANCE = 'MAINTENANCE',
  QUARANTINED = 'QUARANTINED',
}

export enum DeviceEvent {
  REGISTER = 'REGISTER',
  READY = 'READY',
  RESERVE = 'RESERVE',
  LEASE = 'LEASE',
  START_EXECUTION = 'START_EXECUTION',
  RELEASE = 'RELEASE',
  CLEANUP_SUCCEEDED = 'CLEANUP_SUCCEEDED',
  CLEANUP_FAILED = 'CLEANUP_FAILED',
  /** A device back in service still holds an earlier session's data: wipe it before it is used. */
  CLEANUP_REQUIRED = 'CLEANUP_REQUIRED',
  QUARANTINE = 'QUARANTINE',
  UNQUARANTINE = 'UNQUARANTINE',
  ENTER_MAINTENANCE = 'ENTER_MAINTENANCE',
  EXIT_MAINTENANCE = 'EXIT_MAINTENANCE',
}

const S = DeviceState;
const E = DeviceEvent;

function from(states: DeviceState[], to: DeviceState): Partial<Record<DeviceState, DeviceState>> {
  return Object.fromEntries(states.map((s) => [s, to]));
}

const TRANSITIONS: Record<DeviceEvent, Partial<Record<DeviceState, DeviceState>>> = {
  [E.REGISTER]: { [S.DISCOVERED]: S.REGISTERED },
  // The first "ready" report. Later ones only change the connection state.
  [E.READY]: { [S.REGISTERED]: S.AVAILABLE },
  [E.RESERVE]: { [S.AVAILABLE]: S.RESERVED },
  [E.LEASE]: { [S.AVAILABLE]: S.LEASED, [S.RESERVED]: S.LEASED },
  [E.START_EXECUTION]: { [S.LEASED]: S.EXECUTING },
  // A reservation that was never used has nothing to clean up.
  [E.RELEASE]: { [S.RESERVED]: S.AVAILABLE, [S.LEASED]: S.CLEANUP, [S.EXECUTING]: S.CLEANUP },
  [E.CLEANUP_SUCCEEDED]: { [S.CLEANUP]: S.AVAILABLE },
  [E.CLEANUP_FAILED]: { [S.CLEANUP]: S.QUARANTINED },
  // A device whose cleanup never finished (docs/adr/0013): right after leaving maintenance or
  // quarantine, or found owing one while free or reserved, as after a restore (docs/adr/0050).
  // A reserved device goes back to RESERVED once cleaned.
  [E.CLEANUP_REQUIRED]: { [S.AVAILABLE]: S.CLEANUP, [S.RESERVED]: S.CLEANUP },
  [E.QUARANTINE]: from([S.REGISTERED, S.AVAILABLE, S.CLEANUP], S.QUARANTINED),
  [E.UNQUARANTINE]: { [S.QUARANTINED]: S.AVAILABLE },
  [E.ENTER_MAINTENANCE]: from([S.REGISTERED, S.AVAILABLE, S.QUARANTINED], S.MAINTENANCE),
  [E.EXIT_MAINTENANCE]: { [S.MAINTENANCE]: S.AVAILABLE },
};

/** Whether the device's Node can reach it and use it. Driven only by what Nodes report. */
export enum ConnectionState {
  /** Reported by its Node, attached and usable. */
  CONNECTED = 'CONNECTED',
  /** Reported by its Node but not usable: unauthorized, untrusted, locked, still booting. */
  NOT_READY = 'NOT_READY',
  /** Missing from its Node's inventory, or the Node itself is gone. */
  DISCONNECTED = 'DISCONNECTED',
}

export enum ConnectionEvent {
  /** The Node reports the device attached and ready. */
  REPORTED_READY = 'REPORTED_READY',
  /** The Node reports the device attached but not ready. */
  REPORTED_NOT_READY = 'REPORTED_NOT_READY',
  /** The device is missing from an inventory, or its Node disconnected or went silent. */
  LOST = 'LOST',
}

const CONNECTION_TARGET: Record<ConnectionEvent, ConnectionState> = {
  [ConnectionEvent.REPORTED_READY]: ConnectionState.CONNECTED,
  [ConnectionEvent.REPORTED_NOT_READY]: ConnectionState.NOT_READY,
  [ConnectionEvent.LOST]: ConnectionState.DISCONNECTED,
};

/**
 * The connection state after an event. Every report is accepted from every state: the Node's
 * latest word is the truth about reachability, and the operational state is not affected.
 */
export function connectionTransition(
  _state: ConnectionState,
  event: ConnectionEvent,
): ConnectionState {
  return CONNECTION_TARGET[event];
}

/** The connection event for one device in a Node's inventory report. */
export function reportedConnectionEvent(ready: boolean): ConnectionEvent {
  return ready ? ConnectionEvent.REPORTED_READY : ConnectionEvent.REPORTED_NOT_READY;
}

export class InvalidDeviceTransitionError extends Error {
  constructor(
    readonly state: DeviceState,
    readonly event: DeviceEvent,
  ) {
    super(`Device in state ${state} cannot handle event ${event}`);
    this.name = 'InvalidDeviceTransitionError';
  }
}

export function canTransition(state: DeviceState, event: DeviceEvent): boolean {
  return TRANSITIONS[event][state] !== undefined;
}

export function transition(state: DeviceState, event: DeviceEvent): DeviceState {
  const next = TRANSITIONS[event][state];
  if (next === undefined) throw new InvalidDeviceTransitionError(state, event);
  return next;
}

/** States in which the device is held by a lease or reservation. */
export const OWNED_STATES: readonly DeviceState[] = [S.RESERVED, S.LEASED, S.EXECUTING];

/** Operational states a lease can be granted from (the device must also be CONNECTED). */
export const LEASABLE_STATES: readonly DeviceState[] = Object.values(DeviceState).filter((s) =>
  canTransition(s, E.LEASE),
);

/**
 * Whether a device may be handed out now: reachable and ready, and in a leasable operational
 * state. A RESERVED device is leasable only by its reservation owner; that check is the caller's.
 */
export function isLeasable(connection: ConnectionState, state: DeviceState): boolean {
  return connection === ConnectionState.CONNECTED && LEASABLE_STATES.includes(state);
}
