import type { Principal } from '../auth/principal';
import { mayActOnSession, SESSION_OWNED_BY_ANOTHER } from '../auth/sessionOwnership';
import type { SessionCreator } from '../auth/sessionOwnership';
import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import {
  AIRPLANE_CAPABILITY,
  airplaneRefusal,
  isNetworkProfile,
  lossPpmOf,
  NETWORK_COMMAND,
  NETWORK_LOSS,
  OFFLINE_CAPABILITY,
  offlineRefusal,
  PROFILE_LIST,
  shapes,
  stateOf,
  type NetworkProfile,
  type NetworkState,
} from '../automation/networkProfiles';

/**
 * The network of a device held by a lease-only session (`POST /xenon/api/v1/sessions`, the
 * dashboard's take control): a profile or airplane mode, sent to the Node as `device.network`
 * under the lease's fencing token (docs/adr/0032, amended 2026-12-05). The Node records the
 * radios at the grant and cleanup puts them back. An Appium session changes its own network with
 * `xenon: setNetworkProfile` / `setAirplaneMode`, whose state lives with it, so it is refused here.
 */

/** The Node bounds an airplane switch, rollback included, at 40 s. */
const TIMEOUT_MS = 60_000;

export type NetworkChange =
  | { kind: 'profile'; profile: NetworkProfile; lossPpm: number }
  | { kind: 'airplane'; enabled: boolean };

/** What the device's network is after a change, as the Node read it back. */
export type NetworkControlAnswer =
  | { airplane: boolean }
  | { network: Omit<NetworkState, 'commandDelayMs'> };

export class NetworkControlError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Sent with the error, e.g. `outcomeUnknown` when the Node may have acted. */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'NetworkControlError';
  }
}

const bad = (message: string) => new NetworkControlError(400, 'invalid_request', message);

/** The body: `{ profile, packetLoss? }` or `{ airplane }`, exactly one of them. */
export function parseNetworkChange(body: unknown): NetworkChange {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw bad('the body must be { profile, packetLoss? } or { airplane }');
  }
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !['profile', 'packetLoss', 'airplane'].includes(k));
  if (unknown.length > 0) throw bad(`unknown field: ${unknown[0]}`);
  if ('airplane' in b) {
    if ('profile' in b || 'packetLoss' in b) {
      throw bad('send either a profile or airplane mode, not both');
    }
    if (typeof b.airplane !== 'boolean') throw bad('airplane must be true or false');
    return { kind: 'airplane', enabled: b.airplane };
  }
  if (!isNetworkProfile(b.profile)) throw bad(`profile must be one of ${PROFILE_LIST}`);
  const lossPpm = lossPpmOf(b.packetLoss, 'packetLoss');
  if (typeof lossPpm === 'object') throw bad(lossPpm.refusal);
  if (lossPpm > 0 && !shapes(b.profile)) {
    throw bad(`packetLoss is added to 4G, 3G or Edge, not ${b.profile}`);
  }
  return { kind: 'profile', profile: b.profile, lossPpm };
}

/** The Node's refusals that say something about the request or the device. */
const NODE_CODE_STATUS: Record<string, number> = {
  invalid_params: 400,
  unsupported: 501,
  airplane_on: 409,
  // The Node records the radios just after the grant; until then it changes none.
  no_record: 409,
  lease_not_current: 409,
  device_unreachable: 409,
  console_failed: 502,
  not_confirmed: 502,
};

export interface NetworkControlServiceOptions {
  sessions: {
    /** The creator, and whether /wd/hub stored the request as an Appium session. */
    originOf(
      sessionId: string,
      orgId: string,
    ): Promise<(SessionCreator & { webdriver: boolean }) | null>;
  };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  capabilitiesOf?: CapabilitiesOf;
  /**
   * Appium sessions this Hub holds, started or still starting. Asked as well as the stored
   * `webdriver`, which a session started before that column existed, or by a Hub not yet
   * upgraded, lacks (docs/adr/0032).
   */
  automation?: { isAppiumSession(sessionId: string): boolean };
  audit?: AuditSink;
}

export class NetworkControlService {
  constructor(private readonly options: NetworkControlServiceOptions) {}

  async change(p: Principal, sessionId: string, body: unknown): Promise<NetworkControlAnswer> {
    const { sessions, leases, gateway, audit, capabilitiesOf, automation } = this.options;
    const creator = await sessions.originOf(sessionId, p.orgId);
    if (!creator) throw new NetworkControlError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new NetworkControlError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    // Before the body is read: an Appium session is refused whatever was sent.
    if (creator.webdriver || automation?.isAppiumSession(sessionId)) {
      throw new NetworkControlError(
        409,
        'appium_session',
        'an Appium session changes its network with xenon: setNetworkProfile or setAirplaneMode',
      );
    }
    const change = parseNetworkChange(body);
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new NetworkControlError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const event = {
      orgId: p.orgId,
      action: 'session.network_change' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
      detail: {
        deviceId: device.id,
        udid: device.udid,
        ...(change.kind === 'airplane'
          ? { airplane: change.enabled }
          : { profile: change.profile, packetLossPpm: change.lossPpm }),
      },
    };
    const refuse = async (error: NetworkControlError): Promise<never> => {
      await audit?.record({ ...event, outcome: 'failure', reason: error.code });
      throw error;
    };

    // The same platform rules as the test commands; a lease-only session has no tunnel.
    const platform = device.platform;
    const why =
      change.kind === 'airplane'
        ? change.enabled
          ? airplaneRefusal(platform, undefined)
          : null
        : change.profile === 'Offline'
          ? offlineRefusal(platform, undefined)
          : null;
    // 501 like the device's own capability and the Node's `unsupported`: one status per code.
    if (why) return refuse(new NetworkControlError(501, 'unsupported', why));

    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(
        new NetworkControlError(503, 'node_offline', "the device's Node is not connected"),
      );
    }
    if (!gateway.supports(nodeId, NETWORK_COMMAND)) {
      return refuse(
        new NetworkControlError(
          501,
          'not_supported_by_node',
          `the Node does not run ${NETWORK_COMMAND}`,
        ),
      );
    }
    if (
      change.kind === 'profile' &&
      change.lossPpm > 0 &&
      !gateway.supports(nodeId, NETWORK_LOSS)
    ) {
      return refuse(
        new NetworkControlError(501, 'not_supported_by_node', 'the Node adds no packet loss'),
      );
    }
    // Only what the device reported it can do (ADR-0019): Offline and airplane mode need their
    // own capability; the shaping profiles answer what the Node could shape.
    const needs =
      change.kind === 'airplane'
        ? AIRPLANE_CAPABILITY
        : change.profile === 'Offline'
          ? OFFLINE_CAPABILITY
          : null;
    if (needs && capabilitiesOf && !deviceSupports(await capabilitiesOf(device.id), needs)) {
      return refuse(
        new NetworkControlError(
          501,
          'unsupported',
          change.kind === 'airplane'
            ? 'this device cannot switch airplane mode'
            : 'this device cannot be taken offline',
        ),
      );
    }

    let result: any;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: NETWORK_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params:
          change.kind === 'airplane'
            ? { airplane: change.enabled }
            : {
                profile: change.profile,
                ...(change.lossPpm > 0 ? { loss_ppm: change.lossPpm } : {}),
              },
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    if (change.kind === 'airplane') {
      if (result?.airplane !== change.enabled) {
        return refuse(
          new NetworkControlError(
            502,
            'not_confirmed',
            `the Node did not report airplane mode ${change.enabled ? 'on' : 'off'}`,
          ),
        );
      }
      await audit?.record({ ...event, outcome: 'success' });
      return { airplane: change.enabled };
    }
    // No forwarded commands to delay: only what the device's traffic got.
    const { commandDelayMs: _delay, ...network } = stateOf(change.profile, result, change.lossPpm);
    await audit?.record({ ...event, outcome: 'success' });
    return { network };
  }
}

function commandError(err: unknown): NetworkControlError {
  if (!(err instanceof CommandError)) {
    return new NetworkControlError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new NetworkControlError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      return new NetworkControlError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new NetworkControlError(503, 'node_offline', err.message);
    default:
      // A timeout may come after the Node switched the radios: say the state is unknown.
      return new NetworkControlError(504, err.code, err.message, {
        outcomeUnknown: err.outcomeUnknown,
      });
  }
}
