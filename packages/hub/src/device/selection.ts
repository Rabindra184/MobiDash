/**
 * What a session request asks of its device (docs/adr/0020): read once from the capabilities,
 * the same way when the request is created and when it is served.
 */

/** A selector the Hub reads is malformed or names nothing that exists: 400, nothing queued. */
export class SelectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectorError';
  }
}

/**
 * The device would be charged to one of several of the creator's teams, at least one with a
 * device limit, and the request names none (ADR-0046): 400 `team_required`. A SelectorError, so
 * every surface that refuses a bad selector refuses this too.
 */
export class TeamRequiredError extends SelectorError {
  readonly code = 'team_required';
  constructor(
    message = 'Several of your teams could be charged for this device and one has a device limit; name one with xenon:team',
  ) {
    super(message);
    this.name = 'TeamRequiredError';
  }
}

/** The request names a pool its creator is not a member of: 403, nothing queued. */
export class PoolAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PoolAccessError';
  }
}

export interface DeviceSelectors {
  platform?: string;
  versionPrefix?: string;
  udid?: string;
  tags?: string[];
  model?: string;
  manufacturer?: string;
  group?: string;
  pool?: string;
  /** A team the creator is in, by id or name (ADR-0038): only it counts on team pools. */
  team?: string;
  capabilities?: string[];
  udids?: string[];
  minVersion?: string;
  maxVersion?: string;
  node?: string;
  nodeHost?: string;
  deviceClass?: 'phone' | 'tablet';
  /** `real`, `emulator` or `simulator`, as the Node reported the device (docs/adr/0039). */
  deviceType?: 'real' | 'emulator' | 'simulator';
}

/**
 * Checks the named group, pool and team exist and that the creator may use them; a key limited to
 * a team (`keyTeam`) is held to it. Returns the team's id when one applies.
 */
export interface SelectionCheck {
  check(
    orgId: string,
    creator: { type: string; id: string },
    selectors: DeviceSelectors,
    keyTeam?: string | null,
  ): Promise<{ teamId?: string } | void>;
}

/** Longest selector value accepted; nothing the Hub stores is longer. */
const MAX_VALUE = 256;
const MAX_LIST = 64;

function optionalString(caps: Record<string, unknown>, name: string): string | undefined {
  const value = caps[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_VALUE) {
    throw new SelectorError(
      `${name} must be a non-empty string of at most ${MAX_VALUE} characters`,
    );
  }
  return value.trim();
}

function optionalList(caps: Record<string, unknown>, name: string): string[] | undefined {
  const value = caps[name];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_LIST ||
    !value.every((v) => typeof v === 'string' && v !== '' && v.length <= MAX_VALUE)
  ) {
    throw new SelectorError(`${name} must be an array of at most ${MAX_LIST} non-empty strings`);
  }
  return value.length ? [...new Set(value as string[])] : undefined;
}

const VERSION = /^\d{1,6}(\.\d{1,6}){0,5}$/;

/** An OS version bound: dotted numbers, as a string or a bare number (`14`). */
function optionalVersion(caps: Record<string, unknown>, name: string): string | undefined {
  const value = caps[name];
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !VERSION.test(text.trim())) {
    throw new SelectorError(`${name} must be a version such as "17" or "17.4"`);
  }
  return text.trim();
}

function optionalClass(
  caps: Record<string, unknown>,
  name: string,
): 'phone' | 'tablet' | undefined {
  const value = caps[name];
  if (value === undefined || value === null) return undefined;
  if (value !== 'phone' && value !== 'tablet') {
    throw new SelectorError(`${name} must be "phone" or "tablet"`);
  }
  return value;
}

const DEVICE_TYPES = ['real', 'emulator', 'simulator'] as const;

function optionalDeviceType(
  caps: Record<string, unknown>,
  name: string,
): DeviceSelectors['deviceType'] {
  const value = caps[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(DEVICE_TYPES as readonly string[]).includes(value)) {
    throw new SelectorError(`${name} must be "real", "emulator" or "simulator"`);
  }
  return value as DeviceSelectors['deviceType'];
}

/** Appium's own capabilities keep their old, lenient reading: anything but a string is ignored. */
function appiumString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Read the selectors from a request's capabilities. Throws SelectorError for a malformed `xenon:`
 * selector rather than ignoring it: an ignored restriction would match any device.
 */
export function parseSelectors(capabilities: Record<string, unknown>): DeviceSelectors {
  return {
    platform: appiumString(capabilities['platformName']),
    versionPrefix: appiumString(capabilities['appium:platformVersion']),
    udid: appiumString(capabilities['appium:udid']),
    tags: optionalList(capabilities, 'xenon:tags'),
    model: optionalString(capabilities, 'xenon:model'),
    manufacturer: optionalString(capabilities, 'xenon:manufacturer'),
    group: optionalString(capabilities, 'xenon:group'),
    pool: optionalString(capabilities, 'xenon:pool'),
    team: optionalString(capabilities, 'xenon:team'),
    capabilities: optionalList(capabilities, 'xenon:capabilities'),
    udids: optionalList(capabilities, 'xenon:udids'),
    // A lower bound of 17.0 is 17: trailing zeros would put a device reporting "17" below it.
    minVersion: optionalVersion(capabilities, 'xenon:minVersion')?.replace(/(\.0+)+$/, ''),
    maxVersion: optionalVersion(capabilities, 'xenon:maxVersion'),
    node: optionalString(capabilities, 'xenon:node'),
    nodeHost: optionalString(capabilities, 'xenon:nodeHost'),
    deviceClass: optionalClass(capabilities, 'xenon:deviceClass'),
    deviceType: optionalDeviceType(capabilities, 'xenon:deviceType'),
  };
}
