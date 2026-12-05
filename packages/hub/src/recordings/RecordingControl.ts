/**
 * On-demand recording (docs/adr/0048): start and stop recording a running session's device
 * mid-session, not only through `xenon:record` at its start. The Node records with the same
 * limits and uploads each part as a `video` artifact of the session, placed on the Hub's clock by
 * its first frame (ADR-0037), so marks, bookmarks, the player and proof bundles take it as they
 * take a recording asked for at the start.
 *
 * Bound like input: the caller needs `devices:control` and must be the session's creator (or a
 * role that acts on others' sessions), while the session holds its device. Used by
 * `POST /xenon/api/v1/sessions/:id/recording/start|stop`, the `xenon: startRecording` /
 * `xenon: stopRecording` scripts and the MCP recording tools, always as the real caller.
 *
 * The recording limits (`XENON_RECORDING_MAX_SECONDS`, `_MAX_BYTES`) hold per session, not per
 * take: each start asks the Node for what is left, and a session gets at most `MAX_TAKES` takes,
 * one start per `MIN_START_INTERVAL_MS`.
 */
import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import { can, type Principal } from '../auth/principal';
import { mayActOnSession, SESSION_OWNED_BY_ANOTHER } from '../auth/sessionOwnership';
import type { SessionCreator } from '../auth/sessionOwnership';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, type NodeGateway } from '../node-gateway/NodeGateway';
import type { RecordingLimits } from '../session/LeasedSessionService';
import {
  MANUAL_NOT_KEPT_MESSAGE,
  ManualNotKeptError,
  type ManualSessions,
} from '../session/manualSessions';

export const RECORDING_START_COMMAND = 'recording.start';
export const RECORDING_STOP_COMMAND = 'recording.stop';
/** What a device lists when its Node can record it (ADR-0019). */
const RECORDING_CAPABILITY = 'session.recording';
/** A stop waits for the capture source to go (the Node allows it 10 s). */
const TIMEOUT_MS = 30_000;
/** Takes one session may start, the one asked for at its start included. */
export const MAX_TAKES = 20;
/** A session's starts come at most this often. */
export const MIN_START_INTERVAL_MS = 5_000;
/** The least the Node is asked to record (its own floors: 1 s, 1 MiB). */
const MIN_TAKE_SECONDS = 1;
const MIN_TAKE_BYTES = 1024 * 1024;
/** Ledgers of sessions not touched for this long are dropped. */
const LEDGER_IDLE_MS = 48 * 3600_000;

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

/** Who asks: always the real caller, whose permissions and identity apply. */
export interface RecordingCaller {
  principal: Principal;
}

/** What one session has recorded so far, as this Hub saw its starts and stops. */
interface Ledger {
  takes: number;
  /** Seconds of takes already stopped. */
  seconds: number;
  /** When the take that runs now started (ms); null when none runs. */
  runningSince: number | null;
  lastStartAt: number;
  touched: number;
}

export interface RecordingControlOptions {
  db: any;
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  /** The limits of ADR-0018; null while artifact storage is not configured. */
  limits: () => RecordingLimits | null;
  capabilitiesOf?: CapabilitiesOf;
  audit?: AuditSink;
  /** Nothing is stored under an unkept manual session; its tester's start keeps it. */
  manual?: Pick<ManualSessions, 'beforeStore'>;
  /** The clock, for tests. */
  now?: () => number;
}

export class RecordingControl {
  /**
   * Writes a note on the session's command timeline, when it is an Appium session; set by the
   * service that owns the timeline cursors (`AutomationService`).
   */
  note: ((orgId: string, sessionId: string, name: string, detail: string | null) => void) | null =
    null;
  private readonly ledgers = new Map<string, Ledger>();
  private readonly now: () => number;

  constructor(private readonly options: RecordingControlOptions) {
    this.now = options.now ?? Date.now;
  }

  start(caller: RecordingCaller, sessionId: string, via: string): Promise<RecordingAnswer> {
    return this.run(caller, sessionId, via, 'start');
  }

  stop(caller: RecordingCaller, sessionId: string, via: string): Promise<RecordingAnswer> {
    return this.run(caller, sessionId, via, 'stop');
  }

  /**
   * The session's ledger. Kept in this process: after a restart a session recorded at its start
   * counts as one take running since then, and the bytes come from its stored videos anyway.
   */
  private async ledgerOf(orgId: string, sessionId: string): Promise<Ledger> {
    const now = this.now();
    for (const [id, l] of this.ledgers) {
      if (now - l.touched > LEDGER_IDLE_MS) this.ledgers.delete(id);
    }
    const key = `${orgId}\u0000${sessionId}`;
    let ledger = this.ledgers.get(key);
    if (!ledger) {
      const request = await this.options.db.sessionRequest.findFirst({
        where: { id: sessionId, organizationId: orgId },
        select: { recording: true },
      });
      const session =
        request?.recording === 'on'
          ? await this.options.db.session.findFirst({
              where: { id: sessionId, organizationId: orgId },
              select: { startTime: true },
            })
          : null;
      const since = session?.startTime ? new Date(session.startTime).getTime() : null;
      ledger = {
        takes: request?.recording === 'on' ? 1 : 0,
        seconds: 0,
        runningSince: since,
        lastStartAt: 0,
        touched: now,
      };
      this.ledgers.set(key, ledger);
    }
    ledger.touched = now;
    return ledger;
  }

  /** Bytes of video the session has stored. */
  private async storedBytes(orgId: string, sessionId: string): Promise<number> {
    const sum = await this.options.db.artifact.aggregate({
      where: { organizationId: orgId, sessionId, kind: 'video' },
      _sum: { sizeBytes: true },
    });
    return Number(sum?._sum?.sizeBytes ?? 0);
  }

  /** Close the running take, counting at most a whole take's worth of seconds. */
  private closeTake(ledger: Ledger, maxSeconds: number) {
    if (ledger.runningSince === null) return;
    const ran = Math.max(0, (this.now() - ledger.runningSince) / 1000);
    ledger.seconds += Math.min(ran, maxSeconds);
    ledger.runningSince = null;
  }

  private async run(
    caller: RecordingCaller,
    sessionId: string,
    via: string,
    what: 'start' | 'stop',
  ): Promise<RecordingAnswer> {
    const { db, sessions, leases, gateway, capabilitiesOf, audit, manual } = this.options;
    const p = caller.principal;
    const orgId = p.orgId;
    const creator = await sessions.creatorOf(sessionId, orgId);
    if (!creator) throw new RecordingControlError(404, 'unknown_session', 'unknown session');
    // Checked by the route too; here for the script and MCP paths.
    if (!can(p, 'devices:control')) {
      throw new RecordingControlError(403, 'forbidden', 'devices:control is required');
    }
    if (!mayActOnSession(p, creator)) {
      throw new RecordingControlError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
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
      actor: actorOf(p),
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
    // After who may, the lease and storage, before the Node is asked: the Hub refuses the Node's
    // upload for an unkept manual session, so the tester's start keeps it first. A stop stores
    // nothing new.
    if (what === 'start') {
      try {
        await manual?.beforeStore(p, sessionId, 'recording');
      } catch (err) {
        if (!(err instanceof ManualNotKeptError)) throw err;
        return refuse(new RecordingControlError(409, err.code, MANUAL_NOT_KEPT_MESSAGE));
      }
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
    const ledger = await this.ledgerOf(orgId, sessionId);
    let take: { maxSeconds: number; maxBytes: number } | null = null;
    if (what === 'start' && limits) {
      // While a take runs, a start changes nothing on the Node: no budget is spent on it.
      if (ledger.runningSince === null) {
        if (this.now() - ledger.lastStartAt < MIN_START_INTERVAL_MS) {
          return refuse(
            new RecordingControlError(
              429,
              'too_soon',
              `a session starts recording at most once every ${MIN_START_INTERVAL_MS / 1000} s`,
            ),
          );
        }
        if (ledger.takes >= MAX_TAKES) {
          return refuse(
            new RecordingControlError(
              409,
              'too_many_takes',
              `a session is recorded in at most ${MAX_TAKES} takes`,
            ),
          );
        }
      }
      const seconds = Math.floor(limits.maxSeconds - ledger.seconds);
      const bytes = limits.maxBytes - (await this.storedBytes(orgId, sessionId));
      if (seconds < MIN_TAKE_SECONDS || bytes < MIN_TAKE_BYTES) {
        return refuse(
          new RecordingControlError(
            409,
            'recording_limit_reached',
            'the session has used its recording time or size (XENON_RECORDING_MAX_SECONDS, ' +
              'XENON_RECORDING_MAX_BYTES)',
          ),
        );
      }
      take = { maxSeconds: seconds, maxBytes: bytes };
      if (ledger.runningSince === null) ledger.lastStartAt = this.now();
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
          ...(take && limits
            ? {
                owner_id: sessionId,
                recording: {
                  max_size: limits.maxSize,
                  max_bytes: take.maxBytes,
                  max_seconds: take.maxSeconds,
                  bit_rate: limits.bitRate,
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
    const maxSeconds = limits?.maxSeconds ?? Number.POSITIVE_INFINITY;
    if (state === 'started') {
      // A take that ended on the Node by itself (a limit) is over: count it before the next.
      this.closeTake(ledger, take?.maxSeconds ?? maxSeconds);
      ledger.takes++;
      ledger.runningSince = this.now();
      // The session is a recorded one from now: the player, the filter and its outcome say so.
      await db.session.updateMany({
        where: { id: sessionId, organizationId: orgId },
        data: { videoRecordingEnabled: true },
      });
      await db.sessionRequest.updateMany({
        where: { id: sessionId, organizationId: orgId },
        data: { recording: 'on' },
      });
    } else if (state === 'stopped' || state === 'not_recording') {
      this.closeTake(ledger, maxSeconds);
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
