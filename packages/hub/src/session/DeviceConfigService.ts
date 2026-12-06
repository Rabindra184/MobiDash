import type { Principal } from '../auth/principal';
import { mayActOnSession, SESSION_OWNED_BY_ANOTHER } from '../auth/sessionOwnership';
import type { SessionCreator } from '../auth/sessionOwnership';
import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';

export const CONFIGURE_COMMAND = 'device.configure';
/** Installing Appium Settings, then a mock location that takes a few seconds to show. */
const TIMEOUT_MS = 120_000;

/**
 * The settings a session may change on its device (ADR-0024), as the API names them, with the
 * Node's parameter and the device capability each needs. Support differs per setting and
 * platform, so each is a capability of its own.
 */
export const DEVICE_SETTINGS = {
  locale: { param: 'locale', capability: 'device.locale' },
  timeZone: { param: 'time_zone', capability: 'device.time_zone' },
  appearance: { param: 'appearance', capability: 'device.appearance' },
  fontScale: { param: 'font_scale', capability: 'device.font_scale' },
  displayDensity: { param: 'display_density', capability: 'device.display_density' },
  time: { param: 'time', capability: 'device.time' },
  location: { param: 'location', capability: 'device.location' },
  // A PIN the session sets and cleanup removes, Android only (CFG-015, ADR-0055).
  screenLock: { param: 'screen_lock', capability: 'device.screen_lock' },
  // Portrait or landscape, once; cleanup puts it back (CFG-004, ADR-0024).
  orientation: { param: 'orientation', capability: 'device.orientation' },
} as const;

export type DeviceSetting = keyof typeof DEVICE_SETTINGS;
export type Orientation = 'portrait' | 'landscape';

/** A refusal with the HTTP status the router answers and a stable code. */
export class DeviceConfigError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'DeviceConfigError';
  }
}

/** The Node's error codes that say something about the request or the device. */
const NODE_CODE_STATUS: Record<string, number> = {
  invalid_params: 400,
  unsupported: 501,
  lease_not_current: 409,
  device_unreachable: 409,
  device_busy: 409,
  // An iPhone rotates through its input runner, which is up only while a session runs it.
  no_runner: 409,
  configure_failed: 502,
};

const LOCALE = /^[A-Za-z]{2,3}([-_][A-Za-z]{4})?([-_]([A-Za-z]{2}|[0-9]{3}))?$/;
const TIME_ZONE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/;
/** Android's PIN range. It reaches `adb shell` on the Node, which checks again. */
const PIN = /^[0-9]{4,16}$/;

const bad = (message: string) => new DeviceConfigError(400, 'invalid_request', message);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Checks the body and turns it into the Node's parameters. The Node checks again; this answers
 * an obviously wrong request without a round trip, and keeps anything else from reaching it.
 */
export function parseDeviceSettings(body: unknown): {
  settings: DeviceSetting[];
  params: Record<string, unknown>;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw bad('the body must be an object of settings');
  }
  const params: Record<string, unknown> = {};
  const settings: DeviceSetting[] = [];
  for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
    if (!(name in DEVICE_SETTINGS)) throw bad(`unknown setting: ${name}`);
    const setting = name as DeviceSetting;
    switch (setting) {
      case 'locale':
        if (typeof value !== 'string' || !LOCALE.test(value)) {
          throw bad('locale must be a BCP 47 tag such as de-DE');
        }
        break;
      case 'timeZone':
        if (
          typeof value !== 'string' ||
          value.length > 64 ||
          !TIME_ZONE.test(value) ||
          value.includes('..')
        ) {
          throw bad('timeZone must be an IANA time zone such as Europe/Berlin');
        }
        break;
      case 'appearance':
        if (value !== 'light' && value !== 'dark') throw bad('appearance must be light or dark');
        break;
      case 'orientation':
        if (value !== 'portrait' && value !== 'landscape') {
          throw bad('orientation must be portrait or landscape');
        }
        break;
      case 'fontScale':
        if (!finite(value) || value < 0.5 || value > 3) {
          throw bad('fontScale must be a number from 0.5 to 3');
        }
        break;
      case 'displayDensity':
        if (!Number.isInteger(value) || (value as number) < 72 || (value as number) > 1000) {
          throw bad('displayDensity must be a whole number of dpi from 72 to 1000');
        }
        break;
      case 'time':
        if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
          throw bad('time must be an ISO 8601 date and time');
        }
        // The Node takes RFC 3339 with a zone; normalise to UTC.
        params[DEVICE_SETTINGS.time.param] = new Date(value).toISOString();
        settings.push(setting);
        continue;
      case 'screenLock': {
        // The value is never quoted back: it is the PIN.
        const pin = (value as Record<string, unknown> | null)?.pin;
        if (
          value !== null &&
          (typeof value !== 'object' || typeof pin !== 'string' || !PIN.test(pin))
        ) {
          throw bad('screenLock must be { pin: 4 to 16 digits } or null');
        }
        params.screen_lock = value === null ? null : { pin };
        settings.push(setting);
        continue;
      }
      case 'location': {
        if (value !== null) {
          const v = value as Record<string, unknown>;
          if (
            !v ||
            typeof v !== 'object' ||
            !finite(v.latitude) ||
            !finite(v.longitude) ||
            Math.abs(v.latitude) > 90 ||
            Math.abs(v.longitude) > 180 ||
            (v.altitude !== undefined && v.altitude !== null && !finite(v.altitude))
          ) {
            throw bad('location must be { latitude, longitude, altitude? } or null');
          }
          params.location = {
            latitude: v.latitude,
            longitude: v.longitude,
            ...(finite(v.altitude) ? { altitude: v.altitude } : {}),
          };
          settings.push(setting);
          continue;
        }
        break;
      }
    }
    params[DEVICE_SETTINGS[setting].param] = value;
    settings.push(setting);
  }
  if (settings.length === 0) throw bad('no setting given');
  return { settings, params };
}

export interface DeviceConfigServiceOptions {
  sessions: {
    /** The creator, and whether /wd/hub stored the request as an Appium session. */
    originOf(
      sessionId: string,
      orgId: string,
    ): Promise<(SessionCreator & { webdriver: boolean }) | null>;
  };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  /** The device's reported capabilities (ADR-0019); without it every device counts as unknown. */
  capabilitiesOf?: CapabilitiesOf;
  /** Appium sessions this Hub holds, as `NetworkControlService` asks (docs/adr/0032). */
  automation?: { isAppiumSession(sessionId: string): boolean };
  audit?: AuditSink;
}

export interface DeviceConfigAnswer {
  applied: DeviceSetting[];
  /** What the device shows after a rotation; `unknown` when the Node could not read it back. */
  orientation?: { requested: Orientation; current: Orientation | 'unknown' };
}

const isOrientation = (v: unknown): v is Orientation => v === 'portrait' || v === 'landscape';

/**
 * What was asked is the request's own orientation, never the Node's echo of it; the Node's
 * `current` is kept only when it is a value the protocol allows.
 */
function orientationAnswer(
  asked: unknown,
  result: Record<string, unknown> | undefined,
): DeviceConfigAnswer['orientation'] {
  const o = result?.orientation as Record<string, unknown> | null | undefined;
  if (!isOrientation(asked) || !o || typeof o !== 'object') return undefined;
  if (!isOrientation(o.current) && o.current !== 'unknown') return undefined;
  return { requested: asked, current: o.current as Orientation | 'unknown' };
}

/**
 * Locale, time zone, appearance, font scale, density, clock, location, screen-lock PIN and
 * orientation of the device a session holds (CFG-001–004, CFG-015, CFG-017–019; ADR-0024,
 * ADR-0055). The command
 * carries the lease's fencing token, so nothing is changed for a lease that has moved on, and the
 * Node's cleanup puts every change back when the lease ends (CFG-020).
 */
export class DeviceConfigService {
  constructor(private readonly options: DeviceConfigServiceOptions) {}

  async configure(p: Principal, sessionId: string, body: unknown): Promise<DeviceConfigAnswer> {
    const { sessions, leases, gateway, audit, capabilitiesOf, automation } = this.options;
    const creator = await sessions.originOf(sessionId, p.orgId);
    if (!creator) throw new DeviceConfigError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new DeviceConfigError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    const { settings, params } = parseDeviceSettings(body);
    // An Appium session has its own rotation command, and the driver would undo ours.
    if (
      settings.includes('orientation') &&
      (creator.webdriver || automation?.isAppiumSession(sessionId))
    ) {
      throw new DeviceConfigError(
        409,
        'appium_session',
        'an Appium session rotates with its own orientation command',
      );
    }
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new DeviceConfigError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    // Names only: a location or a time is the test's business, not the audit log's.
    const event = {
      orgId: p.orgId,
      action: 'session.configure_device' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
      detail: { deviceId: device.id, udid: device.udid, settings: settings.join(',') },
    };
    const refuse = async (error: DeviceConfigError): Promise<never> => {
      // The code only: the Node's message can quote the location or time that was asked for.
      await audit?.record({ ...event, outcome: 'failure', reason: error.code });
      throw error;
    };

    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(
        new DeviceConfigError(503, 'node_offline', "the device's Node is not connected"),
      );
    }
    if (!gateway.supports(nodeId, CONFIGURE_COMMAND)) {
      return refuse(
        new DeviceConfigError(
          501,
          'not_supported_by_node',
          `the Node does not run ${CONFIGURE_COMMAND}`,
        ),
      );
    }
    // Refused before anything is sent when the device says it cannot (ADR-0019): all or none.
    if (capabilitiesOf) {
      const stored = await capabilitiesOf(device.id);
      const missing = settings.filter(
        (s) => !deviceSupports(stored, DEVICE_SETTINGS[s].capability),
      );
      if (missing.length > 0) {
        return refuse(
          new DeviceConfigError(
            501,
            'unsupported',
            `this device cannot set ${missing.join(', ')}`,
            { unsupported: missing },
          ),
        );
      }
    }

    let result: Record<string, unknown> | undefined;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: CONFIGURE_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params,
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    await audit?.record({ ...event, outcome: 'success' });
    const orientation = settings.includes('orientation')
      ? orientationAnswer(params.orientation, result)
      : undefined;
    return { applied: settings, ...(orientation ? { orientation } : {}) };
  }
}

/** What the caller is told when the Node command did not succeed. */
function commandError(err: unknown): DeviceConfigError {
  if (!(err instanceof CommandError)) {
    return new DeviceConfigError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new DeviceConfigError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      return new DeviceConfigError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new DeviceConfigError(503, 'node_offline', err.message);
    default:
      return new DeviceConfigError(504, err.code, err.message, {
        outcomeUnknown: err.outcomeUnknown,
      });
  }
}
