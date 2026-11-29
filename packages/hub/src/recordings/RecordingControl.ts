/**
 * On-demand recording (docs/adr/0048): start and stop recording a running session's device
 * mid-session, not only through `xenon:record` at its start. The Node records with the same
 * limits and uploads each part as a `video` artifact of the session, placed on the Hub's clock by
 * its first frame (ADR-0037), so marks, bookmarks, the player and proof bundles take it as they
 * take a recording asked for at the start.
 *
 * Bound like input: the session's creator (or a role that acts on others' sessions), while it
 * holds its device. Used by `POST /xenon/api/v1/sessions/:id/recording/start|stop`, the
 * `xenon: startRecording` / `xenon: stopRecording` scripts and the MCP recording tools.
 */
import type { AuditSink } from '../audit/AuditService';
import { actorOf, type AuditActor } from '../audit/context';
import { can, type Principal } from '../auth/principal';
import {
  mayActOnSession,
  SESSION_OWNED_BY_ANOTHER,
  type SessionCreator,
} from '../auth/sessionOwnership';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, type NodeGateway } from '../node-gateway/NodeGateway';
import type { RecordingLimits } from '../session/LeasedSessionService';

export const RECORDING_START_COMMAND = 'recording.start';
export const RECORDING_STOP_COMMAND = 'recording.stop';
/** What a device lists when its Node can record it (ADR-0019). */
const RECORDING_CAPABILITY = 'session.recording';
/** A stop waits for the capture source to go (the Node allows it 10 s). */
const TIMEOUT_MS = 30_000;

export type RecordingState = 'started' | 'already_recording' | 'stopped' | 'not_recording';

export interface RecordingAnswer {
  sessionId: string;
  state: RecordingState;
}

/** A refusal with the HTTP status the router answers and a stable code. */
export class RecordingControlError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RecordingControlError';
  }
}

const NODE_CODE_STATUS: Record<string, number> = {
  unsupported: 409,
  lease_not_current: 409,
  unknown_device: 409,
  invalid_params: 500,
};

/** Who asks, as a service sees them: a principal, or a session the caller already checked. */
export type RecordingCaller =
  | { principal: Principal }
  /** The `/wd/hub` path: `/wd/hub` bound the command to the session's creator. */
  | { orgId: string; actor?: AuditActor };

export interface RecordingControlOptions {
  db: any;
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  /** The limits of ADR-0018; null while artifact storage is not configured. */
  limits: () => RecordingLimits | null;
  capabilitiesOf?: CapabilitiesOf;
  audit?: AuditSink;
}

export class RecordingControl {
  /**
   * Writes a note on the session's command timeline, when it is an Appium session; set by the
   * service that owns the timeline cursors (`AutomationService`).
   */
  note: ((orgId: string, sessionId: string, name: string, detail: string | null) => void) | null =
    null;

  constructor(private readonly options: RecordingControlOptions) {}

  start(caller: RecordingCaller, sessionId: string, via: string): Promise<RecordingAnswer> {
    return this.run(caller, sessionId, via, 'start');
  }

  stop(caller: RecordingCaller, sessionId: string, via: string): Promise<RecordingAnswer> {
    return this.run(caller, sessionId, via, 'stop');
  }

  private async run(
    caller: RecordingCaller,
    sessionId: string,
    via: string,
    what: 'start' | 'stop',
  ): Promise<RecordingAnswer> {
    const { db, sessions, leases, gateway, capabilitiesOf, audit } = this.options;
    const orgId = 'principal' in caller ? caller.principal.orgId : caller.orgId;
    const actor = 'principal' in caller ? actorOf(caller.principal) : caller.actor;
    const creator = await sessions.creatorOf(sessionId, orgId);
    if (!creator) throw new RecordingControlError(404, 'unknown_session', 'unknown session');
    if ('principal' in caller) {
      // Checked by the route too; again here for the MCP tools.
      if (!can(caller.principal, 'devices:control')) {
        throw new RecordingControlError(403, 'forbidden', 'devices:control is required');
      }
      if (!mayActOnSession(caller.principal, creator)) {
        throw new RecordingControlError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
      }
    }
    const held = await leases.findActiveByOwner(orgId, { type: 'session', id: sessionId });
    if (!held) {
      // The end of its lease stopped any recording: nothing is left to stop.
      if (what === 'stop') return { sessionId, state: 'not_recording' };
      throw new RecordingControlError(409, 'lease_not_held', 'the session holds no device');
    }
    const { lease, device } = held;
    const event = {
      orgId,
      action: `session.recording_${what}` as const,
      ...(actor ? { actor } : {}),
      target: { type: 'session', id: sessionId },
      detail: { deviceId: device.id, udid: device.udid, via },
    };
    const refuse = async (error: RecordingControlError): Promise<never> => {
      await audit?.record({ ...event, outcome: 'failure', reason: error.message });
      throw error;
    };
    const limits = this.options.limits();
    if (what === 'start' && !limits) {
      return refuse(
        new RecordingControlError(
          501,
          'storage_not_configured',
          'recordings need artifact storage, which this Hub does not have',
        ),
      );
    }
    const command = what === 'start' ? RECORDING_START_COMMAND : RECORDING_STOP_COMMAND;
    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(
        new RecordingControlError(503, 'node_offline', "the device's Node is not connected"),
      );
    }
    if (!gateway.supports(nodeId, command)) {
      return refuse(
        new RecordingControlError(
          409,
          'unsupported',
          "the device's Node cannot start or stop a recording mid-session; ask for one at the " +
            'start with xenon:record',
        ),
      );
    }
    if (
      what === 'start' &&
      capabilitiesOf &&
      !deviceSupports(await capabilitiesOf(device.id), RECORDING_CAPABILITY)
    ) {
      return refuse(
        new RecordingControlError(409, 'unsupported', 'this device cannot be recorded'),
      );
    }
    let result: Record<string, unknown>;
    try {
      result = await gateway.sendCommand(nodeId, {
        commandType: command,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: TIMEOUT_MS,
        params: {
          lease_id: lease.id,
          ...(what === 'start' && limits
            ? {
                owner_id: sessionId,
                recording: {
                  max_size: limits.maxSize,
                  max_bytes: limits.maxBytes,
                  max_seconds: limits.maxSeconds,
                },
              }
            : {}),
        },
      });
    } catch (err) {
      return refuse(commandError(err));
    }
    const state = result.state;
    const known: RecordingState[] =
      what === 'start' ? ['started', 'already_recording'] : ['stopped', 'not_recording'];
    if (typeof state !== 'string' || !known.includes(state as RecordingState)) {
      return refuse(new RecordingControlError(502, 'bad_answer', 'the Node answered no state'));
    }
    if (state === 'started') {
      // The session is a recorded one from now: the player, the filter and its outcome say so.
      await db.session.updateMany({
        where: { id: sessionId, organizationId: orgId },
        data: { videoRecordingEnabled: true },
      });
      await db.sessionRequest.updateMany({
        where: { id: sessionId, organizationId: orgId },
        data: { recording: 'on' },
      });
    }
    await audit?.record({ ...event, outcome: 'success', detail: { ...event.detail, state } });
    // A script writes its own entry, with the command's correlation.
    if (via !== 'webdriver') {
      this.note?.(orgId, sessionId, `recording ${what}`, `${state.replace('_', ' ')} (${via})`);
    }
    return { sessionId, state: state as RecordingState };
  }
}

function commandError(err: unknown): RecordingControlError {
  if (!(err instanceof CommandError)) {
    return new RecordingControlError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new RecordingControlError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      return new RecordingControlError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new RecordingControlError(503, 'node_offline', err.message);
    default:
      return new RecordingControlError(504, err.code, err.message);
  }
}
