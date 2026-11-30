import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import {
  mayActOnSession,
  SESSION_OWNED_BY_ANOTHER,
  type SessionCreator,
} from '../auth/sessionOwnership';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, type NodeGateway } from '../node-gateway/NodeGateway';

export const CAPTURE_COMMAND = 'network.capture';
/** A read of the Node's memory; a dashboard polling every 2 s gives up long before this. */
const TIMEOUT_MS = 10_000;
/** One audit row per viewer and session in this window, however often the dashboard polls. */
const AUDIT_EVERY_MS = 10 * 60_000;
const MAX_AUDIT_KEYS = 10_000;
export const MAX_LIVE_LIMIT = 1000;
/** The Node's own ids: `<session>-<n>`. Anything else is not one of its entries. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** A refusal with the HTTP status the router answers and a stable code. */
export class NetworkLiveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'NetworkLiveError';
  }
}

/** Changes after a cursor: HAR entries without bodies, oldest change first (DBG-009). */
export interface LivePage {
  /** The cursor for the next read. */
  seq: number;
  /** Changes after the cursor the Node no longer holds. */
  dropped: number;
  /** More changes wait after `seq`: read again at once. */
  more: boolean;
  entries: Record<string, unknown>[];
}

export interface NetworkLiveServiceOptions {
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  audit?: AuditSink;
  now?: () => number;
}

/**
 * The live view of a session's network capture (DBG-009, ADR-0034): what the app sends and
 * receives while it runs, read from the capture on the session's Node. Bound like the clipboard
 * and the live device log (ADR-0029): `devices:control` (checked by the router), the session's
 * creator, and the lease the session holds now. The traffic is passed to the caller only; it is
 * never stored, logged, put on the timeline or audited, and the audit trail records only that a
 * viewer followed it, once per viewer and session every ten minutes.
 */
export class NetworkLiveService {
  private readonly audited = new Map<string, number>();

  constructor(private readonly options: NetworkLiveServiceOptions) {}

  async list(
    p: Principal,
    sessionId: string,
    cursor: { since: number; limit: number },
  ): Promise<LivePage> {
    const value = await this.ask(p, sessionId, {
      action: 'list_since',
      since: cursor.since,
      limit: cursor.limit,
    });
    const v: any = value;
    const entries = v?.log?.entries;
    if (
      !Number.isSafeInteger(v?.seq) ||
      v.seq < 0 ||
      !Number.isSafeInteger(v?.dropped) ||
      !Array.isArray(entries)
    ) {
      throw new NetworkLiveError(502, 'capture_failed', 'the Node answered something unexpected');
    }
    return {
      seq: v.seq,
      dropped: v.dropped,
      more: v.more === true,
      entries: entries.filter((e: any) => e !== null && typeof e === 'object'),
    };
  }

  /** One exchange with its bodies; 404 once the Node no longer holds it. */
  async entry(
    p: Principal,
    sessionId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    if (!REQUEST_ID.test(requestId)) {
      throw new NetworkLiveError(404, 'unknown_request', 'no such request in the capture');
    }
    const value: any = await this.ask(p, sessionId, { action: 'get_entry', id: requestId });
    if (!value || typeof value !== 'object' || !('entry' in value)) {
      throw new NetworkLiveError(502, 'capture_failed', 'the Node answered something unexpected');
    }
    if (value.entry === null || typeof value.entry !== 'object') {
      throw new NetworkLiveError(404, 'unknown_request', 'no such request in the capture');
    }
    return value.entry;
  }

  private async ask(
    p: Principal,
    sessionId: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const { sessions, leases, gateway } = this.options;
    const creator = await sessions.creatorOf(sessionId, p.orgId);
    if (!creator) throw new NetworkLiveError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new NetworkLiveError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new NetworkLiveError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      throw new NetworkLiveError(503, 'node_offline', "the device's Node is not connected");
    }
    // A Node that never captures has no capture for this session either.
    if (!gateway.supports(nodeId, CAPTURE_COMMAND)) {
      throw new NetworkLiveError(409, 'not_capturing', 'this session does not capture its traffic');
    }
    let result: Record<string, unknown>;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: CAPTURE_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params,
      });
    } catch (err) {
      throw commandError(err);
    }
    this.noteViewer(p, sessionId, { deviceId: device.id, udid: device.udid });
    return result.value;
  }

  /** The first successful read of a viewer in each window: never the traffic itself. */
  private noteViewer(
    p: Principal,
    sessionId: string,
    detail: { deviceId: string; udid: string },
  ): void {
    const now = (this.options.now ?? Date.now)();
    const actor = actorOf(p);
    const key = `${p.orgId}\u0000${actor.type}\u0000${actor.id}\u0000${sessionId}`;
    const last = this.audited.get(key);
    if (last !== undefined && now - last < AUDIT_EVERY_MS) return;
    this.audited.delete(key);
    this.audited.set(key, now);
    if (this.audited.size > MAX_AUDIT_KEYS) {
      // Oldest first, as a Map iterates; a viewer forgotten early is audited once more.
      for (const [k, at] of this.audited) {
        if (this.audited.size <= MAX_AUDIT_KEYS && now - at < AUDIT_EVERY_MS) break;
        this.audited.delete(k);
      }
    }
    void this.options.audit
      ?.record({
        orgId: p.orgId,
        action: 'session.network_live_view',
        actor,
        target: { type: 'session', id: sessionId },
        outcome: 'success',
        detail,
      })
      .catch(() => undefined);
  }
}

function commandError(err: unknown): NetworkLiveError {
  if (!(err instanceof CommandError)) {
    return new NetworkLiveError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed':
      switch (err.nodeCode) {
        case 'not_capturing':
          return new NetworkLiveError(
            409,
            'not_capturing',
            'this session does not capture its traffic',
          );
        case 'lease_not_current':
          return new NetworkLiveError(409, 'lease_not_held', 'the session holds no device');
        case 'invalid_params':
          // A Node from before the live view refuses the action by name.
          if (/unknown capture action/.test(err.message)) {
            return new NetworkLiveError(
              409,
              'live_unsupported',
              "the device's Node cannot show a capture live; it is shown when the session ends",
            );
          }
          return new NetworkLiveError(502, 'capture_failed', 'the Node could not read the capture');
        default:
          return new NetworkLiveError(502, 'capture_failed', 'the Node could not read the capture');
      }
    case 'rejected':
      return new NetworkLiveError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new NetworkLiveError(503, 'node_offline', err.message);
    default:
      return new NetworkLiveError(504, err.code, err.message);
  }
}
