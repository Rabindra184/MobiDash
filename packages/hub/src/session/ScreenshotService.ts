import { createLogger } from '@xenon-device-management/core';
import type { Principal } from '../auth/principal';
import { mayActOnSession, SESSION_OWNED_BY_ANOTHER } from '../auth/sessionOwnership';
import type { SessionCreator } from '../auth/sessionOwnership';
import type { ArtifactService, ArtifactView } from '../artifacts/ArtifactService';
import type { AuditSink } from '../audit/AuditService';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import { actorOf } from '../audit/context';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import { MANUAL_NOT_KEPT_MESSAGE, ManualNotKeptError, type ManualSessions } from './manualSessions';

const log = createLogger('ScreenshotService');

export const SCREENSHOT_COMMAND = 'device.screenshot';
/** Capture, then an upload of a few MB to object storage. */
const TIMEOUT_MS = 60_000;

/** A refusal with the HTTP status the router answers and a stable code. */
export class ScreenshotError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ScreenshotError';
  }
}

/** The Node's error codes that say something about the request or the device. */
const NODE_CODE_STATUS: Record<string, number> = {
  unsupported: 501,
  lease_not_current: 409,
  device_unreachable: 409,
  screenshot_failed: 502,
  upload_refused: 502,
  upload_failed: 502,
};

export interface ScreenshotServiceOptions {
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  artifacts: Pick<ArtifactService, 'storageConfigured' | 'get'>;
  /** The device's reported capabilities (ADR-0019); without it every device counts as unknown. */
  capabilitiesOf?: CapabilitiesOf;
  audit?: AuditSink;
  /** Nothing is stored under an unkept manual session; its tester's screenshot keeps it. */
  manual?: Pick<ManualSessions, 'beforeStore'>;
}

/**
 * Screenshots of the device a session holds (STR-011). The Node captures the screen and stores it
 * as a `screenshot` artifact of the session (ADR-0012); the command carries the lease's fencing
 * token, so a screenshot is never taken, or filed, for a lease that has moved on.
 */
export class ScreenshotService {
  constructor(private readonly options: ScreenshotServiceOptions) {}

  async take(
    p: Principal,
    sessionId: string,
  ): Promise<ArtifactView & { width: number; height: number }> {
    const { sessions, leases, gateway, artifacts, audit, capabilitiesOf, manual } = this.options;
    const creator = await sessions.creatorOf(sessionId, p.orgId);
    if (!creator) throw new ScreenshotError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new ScreenshotError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    if (!artifacts.storageConfigured) {
      throw new ScreenshotError(503, 'artifact_storage_unavailable', 'no artifact storage');
    }
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new ScreenshotError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const event = {
      orgId: p.orgId,
      action: 'session.screenshot' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
      detail: { deviceId: device.id, udid: device.udid },
    };
    const refuse = async (error: ScreenshotError): Promise<never> => {
      await audit?.record({ ...event, outcome: 'failure', reason: error.message });
      throw error;
    };
    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(new ScreenshotError(503, 'node_offline', "the device's Node is not connected"));
    }
    if (!gateway.supports(nodeId, SCREENSHOT_COMMAND)) {
      return refuse(
        new ScreenshotError(
          501,
          'not_supported_by_node',
          `the Node does not run ${SCREENSHOT_COMMAND}`,
        ),
      );
    }
    // Refused before anything is sent when the device says it cannot (ADR-0019).
    if (capabilitiesOf && !deviceSupports(await capabilitiesOf(device.id), SCREENSHOT_COMMAND)) {
      return refuse(
        new ScreenshotError(501, 'unsupported', 'this device does not support screenshots'),
      );
    }

    // After every refusal the Hub can give itself (those keep nothing), before the Node is asked:
    // the Hub refuses the Node's upload for an unkept manual session, so the tester's screenshot
    // keeps it first.
    try {
      await manual?.beforeStore(p, sessionId, 'screenshot');
    } catch (err) {
      if (!(err instanceof ManualNotKeptError)) throw err;
      return refuse(new ScreenshotError(409, err.code, MANUAL_NOT_KEPT_MESSAGE));
    }

    let result: Record<string, unknown>;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: SCREENSHOT_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params: { session_id: sessionId },
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    const artifactId = typeof result.artifact_id === 'string' ? result.artifact_id : null;
    // Read back from this organisation's artifacts: the Node's word alone is not enough.
    const artifact = artifactId ? await artifacts.get(p.orgId, artifactId) : null;
    if (!artifact || artifact.kind !== 'screenshot' || artifact.sessionId !== sessionId) {
      log.warn(`Session ${sessionId}: the Node answered a screenshot that is not stored here`);
      return refuse(
        new ScreenshotError(502, 'screenshot_missing', 'the screenshot was not stored'),
      );
    }
    await audit?.record({
      ...event,
      outcome: 'success',
      detail: { ...event.detail, artifactId: artifact.id },
    });
    return {
      ...artifact,
      width: Number(result.width) || 0,
      height: Number(result.height) || 0,
    };
  }
}

/** What the caller is told when the Node command did not succeed. */
function commandError(err: unknown): ScreenshotError {
  if (!(err instanceof CommandError)) {
    return new ScreenshotError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new ScreenshotError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      // Refused at acknowledgement: lease_not_current or unknown_device.
      return new ScreenshotError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new ScreenshotError(503, 'node_offline', err.message);
    default:
      return new ScreenshotError(504, err.code, err.message, {
        outcomeUnknown: err.outcomeUnknown,
      });
  }
}
