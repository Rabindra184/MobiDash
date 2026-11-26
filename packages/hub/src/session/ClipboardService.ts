import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import {
  mayActOnSession,
  SESSION_OWNED_BY_ANOTHER,
  type SessionCreator,
} from '../auth/sessionOwnership';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, type NodeGateway } from '../node-gateway/NodeGateway';

export const CLIPBOARD_COMMAND = 'device.clipboard';
/** An input method switch, a broadcast and the switch back, each an `adb shell`. */
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 65_536;

/** A refusal with the HTTP status the router answers and a stable code. */
export class ClipboardError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ClipboardError';
  }
}

const NODE_CODE_STATUS: Record<string, number> = {
  unsupported: 501,
  busy: 409,
  lease_not_current: 409,
  unknown_device: 409,
  clipboard_failed: 502,
  configure_failed: 502,
};

export interface ClipboardServiceOptions {
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  capabilitiesOf?: CapabilitiesOf;
  audit?: AuditSink;
}

/**
 * Reads the clipboard of the device a session holds (CTRL-014, ADR-0029). Bound to the session's
 * lease and creator like input: what someone copied is often a password or a one-time code. The
 * text goes to the caller only; the audit trail records that it was read and how long it was.
 */
export class ClipboardService {
  constructor(private readonly options: ClipboardServiceOptions) {}

  async read(p: Principal, sessionId: string): Promise<{ text: string; truncated: boolean }> {
    const { sessions, leases, gateway, capabilitiesOf, audit } = this.options;
    const creator = await sessions.creatorOf(sessionId, p.orgId);
    if (!creator) throw new ClipboardError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new ClipboardError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new ClipboardError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const event = {
      orgId: p.orgId,
      action: 'session.clipboard_read' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
      detail: { deviceId: device.id, udid: device.udid },
    };
    const refuse = async (error: ClipboardError): Promise<never> => {
      await audit?.record({ ...event, outcome: 'failure', reason: error.message });
      throw error;
    };
    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(new ClipboardError(503, 'node_offline', "the device's Node is not connected"));
    }
    if (!gateway.supports(nodeId, CLIPBOARD_COMMAND)) {
      return refuse(
        new ClipboardError(501, 'not_supported_by_node', 'the Node does not read clipboards'),
      );
    }
    if (capabilitiesOf && !deviceSupports(await capabilitiesOf(device.id), CLIPBOARD_COMMAND)) {
      return refuse(
        new ClipboardError(501, 'unsupported', "this device's clipboard cannot be read here"),
      );
    }
    let result: Record<string, unknown>;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: CLIPBOARD_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params: {},
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    if (typeof result.text !== 'string') {
      return refuse(new ClipboardError(502, 'clipboard_failed', 'the Node sent no text'));
    }
    // The Node already limits it; a Node that did not is cut here, never passed on whole.
    let text = result.text;
    let truncated = result.truncated === true;
    if (Buffer.byteLength(text) > MAX_BYTES) {
      text = Buffer.from(text).subarray(0, MAX_BYTES).toString('utf8').replace(/�$/, '');
      truncated = true;
    }
    await audit?.record({
      ...event,
      outcome: 'success',
      detail: { ...event.detail, length: [...text].length, truncated },
    });
    return { text, truncated };
  }
}

function commandError(err: unknown): ClipboardError {
  if (!(err instanceof CommandError)) {
    return new ClipboardError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new ClipboardError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      return new ClipboardError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new ClipboardError(503, 'node_offline', err.message);
    default:
      return new ClipboardError(504, err.code, err.message);
  }
}
