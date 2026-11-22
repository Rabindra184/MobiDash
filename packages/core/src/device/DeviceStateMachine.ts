/**
 * Device lifecycle state machine. Pure: no I/O, no clock. Callers persist the returned state in
 * the same transaction as whatever caused the event (see LeaseService in @xenon/hub).
 */

export enum DeviceState {
  DISCOVERED = 'DISCOVERED',
  REGISTERED = 'REGISTERED',
  AVAILABLE = 'AVAILABLE',
  RESERVED = 'RESERVED',
  LEASED = 'LEASED',
  EXECUTING = 'EXECUTING',
  CLEANUP = 'CLEANUP',
  DISCONNECTED = 'DISCONNECTED',
  RECOVERING = 'RECOVERING',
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
  /** A recovering device still holds an earlier session's data: wipe it before it is used. */
  CLEANUP_REQUIRED = 'CLEANUP_REQUIRED',
  DISCONNECT = 'DISCONNECT',
  RECONNECT = 'RECONNECT',
  RECOVERY_FAILED = 'RECOVERY_FAILED',
  QUARANTINE = 'QUARANTINE',
  UNQUARANTINE = 'UNQUARANTINE',
  ENTER_MAINTENANCE = 'ENTER_MAINTENANCE',
  EXIT_MAINTENANCE = 'EXIT_MAINTENANCE',
}

const S = DeviceState;
const E = DeviceEvent;

/** Every state a physically attached device can be in when its USB link drops. */
const ATTACHED: DeviceState[] = [
  S.DISCOVERED,
  S.REGISTERED,
  S.AVAILABLE,
  S.RESERVED,
  S.LEASED,
  S.EXECUTING,
  S.CLEANUP,
  S.RECOVERING,
];

function from(states: DeviceState[], to: DeviceState): Partial<Record<DeviceState, DeviceState>> {
  return Object.fromEntries(states.map((s) => [s, to]));
}

const TRANSITIONS: Record<DeviceEvent, Partial<Record<DeviceState, DeviceState>>> = {
  [E.REGISTER]: { [S.DISCOVERED]: S.REGISTERED },
  [E.READY]: { [S.REGISTERED]: S.AVAILABLE, [S.RECOVERING]: S.AVAILABLE },
  [E.RESERVE]: { [S.AVAILABLE]: S.RESERVED },
  [E.LEASE]: { [S.AVAILABLE]: S.LEASED, [S.RESERVED]: S.LEASED },
  [E.START_EXECUTION]: { [S.LEASED]: S.EXECUTING },
  // A reservation that was never used has nothing to clean up.
  [E.RELEASE]: { [S.RESERVED]: S.AVAILABLE, [S.LEASED]: S.CLEANUP, [S.EXECUTING]: S.CLEANUP },
  [E.CLEANUP_SUCCEEDED]: { [S.CLEANUP]: S.AVAILABLE },
  [E.CLEANUP_FAILED]: { [S.CLEANUP]: S.QUARANTINED },
  // In place of READY for a device whose cleanup never finished (docs/adr/0013).
  [E.CLEANUP_REQUIRED]: { [S.RECOVERING]: S.CLEANUP },
  // Quarantined and maintenance devices keep their administrative state while unplugged.
  [E.DISCONNECT]: from(ATTACHED, S.DISCONNECTED),
  [E.RECONNECT]: { [S.DISCONNECTED]: S.RECOVERING },
  [E.RECOVERY_FAILED]: { [S.RECOVERING]: S.QUARANTINED },
  [E.QUARANTINE]: from([S.REGISTERED, S.AVAILABLE, S.CLEANUP, S.RECOVERING], S.QUARANTINED),
  [E.UNQUARANTINE]: { [S.QUARANTINED]: S.RECOVERING },
  [E.ENTER_MAINTENANCE]: from(
    [S.REGISTERED, S.AVAILABLE, S.DISCONNECTED, S.QUARANTINED],
    S.MAINTENANCE,
  ),
  [E.EXIT_MAINTENANCE]: { [S.MAINTENANCE]: S.RECOVERING },
};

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

/** States a lease can be granted from. */
export const LEASABLE_STATES: readonly DeviceState[] = Object.values(DeviceState).filter((s) =>
  canTransition(s, E.LEASE),
);
