import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { createLogger } from '@xenon/core';
import type { SessionCreator } from '../auth/sessionOwnership';
import type { AcquireResult, LeaseService } from '../lease/LeaseService';
import { LeaseNotHeldError } from '../lease/LeaseService';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { DeviceAdminService } from '../device/DeviceAdminService';
import type { DeviceCleanupService } from '../device/DeviceCleanupService';
import type { Principal } from '../auth/principal';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf, SYSTEM_ACTOR } from '../audit/context';
import type { SessionQueue, SessionRequest } from './SessionQueue';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import { parseSelectors, SelectorError, type SelectionCheck } from '../device/selection';
import type { SessionHistory, SessionResult, SessionSummary } from './SessionHistory';

const log = createLogger('LeasedSessionService');

/**
 * Session allocation on the v1 path. Every request is stored in the session queue first and
 * served in priority then arrival order: a Postgres lease decides ownership, then the owning
 * Node is told over the Node gateway. A request that finds no device waits in the database,
 * so it survives a Hub restart. Runs beside the Socket.io SessionRouter until the Rust Node
 * replaces the TypeScript one.
 */

export interface AllocatedSession {
  status: 'ALLOCATED';
  sessionId: string;
  leaseId: string;
  /** Decimal string: a 64-bit value that must not pass through a JSON number. */
  fencingToken: string;
  expiresAt: string;
  device: { id: string; udid: string; nodeId: string; platform: string | null; sdk: string | null };
  /** Present when the request asked to be recorded (`xenon:record`). */
  recording?: SessionRecording;
}

/** What came of a request to record a session (ADR-0018). */
export interface SessionRecording {
  state: 'on' | 'unavailable';
  /** Why not: `storage_not_configured`, `node_unsupported` or `device_unsupported`. */
  reason?: string;
}

/** The capability a Node lists in `supported_commands` when it records leases. */
export const RECORDING_CAPABILITY = 'session.recording';

/** Limits sent to the Node with a recorded lease. */
export interface RecordingLimits {
  maxSize: number;
  maxBytes: number;
  maxSeconds: number;
}

export interface QueuedSession {
  status: 'QUEUED';
  sessionId: string;
  /** Requests ahead of this one. */
  position: number;
  deadlineAt: string;
}

export interface SettledSession {
  /** EXPIRED: it was allocated and its lease ran out without being renewed. */
  status: 'FAILED' | 'TIMED_OUT' | 'CANCELLED' | 'ENDED' | 'EXPIRED';
  sessionId: string;
  reason: string | null;
}

export type SessionOutcome = AllocatedSession | QueuedSession | SettledSession;

export interface CreateSessionOptions {
  /** Lease length once a device is granted; the client renews before it runs out. */
  ttlMs?: number;
  /** How long the request may wait in the queue. */
  queueTimeoutMs?: number;
  priority?: number;
  /** Hold the call open this long for a queued request to get its device. */
  waitMs?: number;
}

export interface LeasedSessionOptions {
  leases: LeaseService;
  queue: SessionQueue;
  gateway: Pick<NodeGateway, 'sendCommand'> & Partial<Pick<NodeGateway, 'supports'>>;
  /**
   * The limits for a recorded session, or null while artifact storage is not configured. Without
   * it no session is recorded.
   */
  recording?: () => RecordingLimits | null;
  /** The device's reported capabilities (ADR-0019); without it every device counts as unknown. */
  capabilitiesOf?: CapabilitiesOf;
  /**
   * Refuses, before anything is queued, a request naming a group or pool that does not exist or
   * a pool its creator is not a member of (ADR-0020). The lease query enforces the same rules.
   */
  selection?: SelectionCheck;
  /** When given, devices whose grants keep failing on the device itself are quarantined. */
  deviceAdmin?: Pick<DeviceAdminService, 'recordGrantFailure' | 'recordGrantSuccess'>;
  /** When given, allocated sessions are recorded as dashboard `Session` rows. */
  history?: Pick<SessionHistory, 'started' | 'ended'> & Partial<Pick<SessionHistory, 'list'>>;
  /** Told when a session's device needs cleaning, so it does not wait for the next sweep. */
  cleanup?: Pick<DeviceCleanupService, 'kick'>;
  /** Where session creation and ends are audited. */
  audit?: AuditSink;
  defaultTtlMs?: number;
  defaultQueueTimeoutMs?: number;
  commandTimeoutMs?: number;
  /** Grants a Node may refuse or leave unanswered before the request fails. */
  maxGrantAttempts?: number;
  /** A claim older than this belongs to a Hub process that died mid-allocation. */
  abandonedClaimMs?: number;
}

export class LeasedSessionService {
  private readonly leases: LeaseService;
  private readonly queue: SessionQueue;
  private readonly gateway: LeasedSessionOptions['gateway'];
  private readonly recording: LeasedSessionOptions['recording'];
  private readonly capabilitiesOf: LeasedSessionOptions['capabilitiesOf'];
  private readonly selection: LeasedSessionOptions['selection'];
  private readonly deviceAdmin: LeasedSessionOptions['deviceAdmin'];
  private readonly history: LeasedSessionOptions['history'];
  private readonly cleanup: LeasedSessionOptions['cleanup'];
  private readonly audit: LeasedSessionOptions['audit'];
  private readonly defaultTtlMs: number;
  private readonly defaultQueueTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxGrantAttempts: number;
  private readonly abandonedClaimMs: number;
  private readonly settled = new EventEmitter();
  private dispatching: Promise<void> | null = null;
  private dispatchAgain = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: LeasedSessionOptions) {
    this.leases = options.leases;
    this.queue = options.queue;
    this.gateway = options.gateway;
    this.recording = options.recording;
    this.capabilitiesOf = options.capabilitiesOf;
    this.selection = options.selection;
    this.deviceAdmin = options.deviceAdmin;
    this.history = options.history;
    this.cleanup = options.cleanup;
    this.audit = options.audit;
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60_000;
    this.defaultQueueTimeoutMs = options.defaultQueueTimeoutMs ?? 5 * 60_000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
    this.maxGrantAttempts = options.maxGrantAttempts ?? 3;
    this.abandonedClaimMs = options.abandonedClaimMs ?? 60_000;
    this.settled.setMaxListeners(0);
  }

  /**
   * Ask for a device of the principal's organisation. Returns ALLOCATED when one was free and
   * no earlier request was waiting for it; otherwise QUEUED, unless `waitMs` gave it time to be
   * served.
   */
  async create(
    principal: Pick<Principal, 'orgId' | 'actor'> & Partial<Pick<Principal, 'keyId'>>,
    capabilities: Record<string, unknown>,
    options: CreateSessionOptions = {},
  ): Promise<SessionOutcome> {
    const sessionId = randomUUID();
    // Capabilities are never recorded: they may carry app credentials.
    return audited(
      this.audit,
      {
        orgId: principal.orgId,
        action: 'session.create',
        actor: actorOf(principal),
        target: { type: 'session', id: sessionId },
      },
      () => this.createSession(sessionId, principal, capabilities, options),
      (outcome) => ({
        detail: {
          status: outcome.status,
          udid: outcome.status === 'ALLOCATED' ? outcome.device.udid : null,
        },
      }),
    );
  }

  private async createSession(
    sessionId: string,
    principal: Pick<Principal, 'orgId' | 'actor'>,
    capabilities: Record<string, unknown>,
    options: CreateSessionOptions,
  ): Promise<SessionOutcome> {
    const orgId = principal.orgId;
    // A reservation is the caller's own: naming someone else's is refused before anything is queued.
    // The bootstrap key (XENON_API_KEY) is the one subject of a pre-identity install, whose CI named
    // reservations by free text: it keeps that contract and may name any owner.
    const named = asString(capabilities['xenon:reservedBy']);
    if (
      named !== undefined &&
      principal.actor.type !== 'bootstrap' &&
      named !== principal.actor.id
    ) {
      throw new ReservationOwnerError('reservation belongs to another user');
    }
    // Malformed, unknown or forbidden selectors are refused here, never queued (ADR-0020).
    const selectors = parseSelectors(capabilities);
    await this.selection?.check(orgId, principal.actor, selectors);
    await this.queue.enqueue({
      id: sessionId,
      organizationId: orgId,
      createdBy: principal.actor,
      capabilities,
      leaseTtlMs: options.ttlMs ?? this.defaultTtlMs,
      queueTimeoutMs: options.queueTimeoutMs ?? this.defaultQueueTimeoutMs,
      priority: options.priority,
    });
    await this.dispatch();
    let outcome = (await this.get(sessionId, orgId))!;
    if (outcome.status === 'QUEUED' && options.waitMs && options.waitMs > 0) {
      outcome = await this.waitUntilServed(sessionId, orgId, options.waitMs);
    }
    return outcome;
  }

  /**
   * Current state of a session request, or null when the id is unknown or the request belongs
   * to another organisation than `orgId`.
   */
  async get(sessionId: string, orgId: string): Promise<SessionOutcome | null> {
    const request = await this.queue.get(sessionId, orgId);
    if (!request) return null;

    if (request.state === 'ALLOCATED') {
      const held = await this.leases.findActiveByOwner(orgId, { type: 'session', id: sessionId });
      if (held) return toAllocated(sessionId, held, request.recording);
      if (await this.queue.finish(sessionId, ['ALLOCATED'], 'EXPIRED', 'lease expired')) {
        await this.history?.ended(sessionId, 'failed', 'lease expired');
        await this.audit?.record({
          orgId,
          action: 'session.end',
          actor: SYSTEM_ACTOR,
          target: { type: 'session', id: sessionId },
          detail: { reason: 'lease expired', result: 'failed' },
        });
      }
      return { status: 'EXPIRED', sessionId, reason: 'lease expired' };
    }
    if (request.state === 'QUEUED' || request.state === 'DISPATCHING') {
      return {
        status: 'QUEUED',
        sessionId,
        position: (await this.queue.positionOf(sessionId)) ?? 0,
        deadlineAt: request.deadlineAt.toISOString(),
      };
    }
    return { status: request.state, sessionId, reason: request.failureReason };
  }

  /**
   * The organisation's sessions that got a device, newest first. Empty when the Hub keeps no
   * session history.
   */
  async list(
    orgId: string,
    options: { limit?: number; before?: Date } = {},
  ): Promise<{ sessions: SessionSummary[]; nextBefore: string | null }> {
    return (await this.history?.list?.(orgId, options)) ?? { sessions: [], nextBefore: null };
  }

  /**
   * Who created the session request (`created_by_type / created_by_id`), or null when the id is
   * unknown or belongs to another organisation than `orgId`.
   */
  async creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> {
    const request = await this.queue.get(sessionId, orgId);
    return request
      ? { createdByType: request.createdByType, createdById: request.createdById }
      : null;
  }

  /**
   * Extend the session's lease. Returns the new expiry, or null when it is no longer held or
   * belongs to another organisation than `orgId`.
   */
  async renew(sessionId: string, orgId: string, ttlMs?: number): Promise<string | null> {
    const held = await this.leases.findActiveByOwner(orgId, { type: 'session', id: sessionId });
    if (!held) return null;
    try {
      const lease = await this.leases.renew(
        held.lease.id,
        held.lease.fencingToken,
        ttlMs ?? this.defaultTtlMs,
      );
      return lease.expiresAt.toISOString();
    } catch (err) {
      if (err instanceof LeaseNotHeldError) return null;
      throw err;
    }
  }

  /**
   * End a session: cancel it if it is still waiting, otherwise free its device. Returns false
   * when there was nothing to end, including a session of another organisation than `orgId`.
   */
  async end(
    sessionId: string,
    orgId: string,
    reason = 'session_ended',
    result: SessionResult = 'success',
  ): Promise<boolean> {
    const audit = (outcome: 'success' | 'failure', detail: Record<string, string | null>) =>
      this.audit?.record({
        orgId,
        action: 'session.end',
        target: { type: 'session', id: sessionId },
        outcome,
        ...(outcome === 'failure' ? { reason: 'no such session, or nothing left to end' } : {}),
        detail: { reason: reason.slice(0, 100), result, ...detail },
      });
    if (!(await this.queue.get(sessionId, orgId))) {
      await audit('failure', {});
      return false;
    }
    if (await this.queue.finish(sessionId, ['QUEUED'], 'CANCELLED', reason)) {
      this.settled.emit(sessionId);
      await audit('success', { state: 'CANCELLED' });
      return true;
    }
    const held = await this.leases.findActiveByOwner(orgId, { type: 'session', id: sessionId });
    if (!held) {
      await audit('failure', {});
      return false;
    }
    const { lease, device } = held;
    if (device.nodeId) {
      // Best effort: the lease ends in the database whether or not the Node hears about it.
      await this.gateway
        .sendCommand(device.nodeId, {
          commandType: 'lease.end',
          deviceUdid: device.udid,
          fencingToken: lease.fencingToken,
          timeoutMs: this.commandTimeoutMs,
          params: { lease_id: lease.id, reason },
        })
        .catch((err) => log.warn(`Session ${sessionId}: lease.end not delivered (${err.message})`));
    }
    const released = await this.leases.release(lease.id, lease.fencingToken, reason);
    await this.queue.finish(sessionId, ['ALLOCATED'], 'ENDED', reason);
    await this.history?.ended(sessionId, result, reason);
    await audit('success', { state: 'ENDED', udid: device.udid });
    this.cleanup?.kick();
    // A device just came free (or will once cleaned): someone may be waiting for it.
    await this.dispatch().catch((err) => log.error(`Dispatch after end failed: ${err}`));
    return released;
  }

  /**
   * Serve the queue once: time out overdue requests, then offer each waiting request a device
   * in order. Safe to call from anywhere and from several Hub processes; calls made while a
   * pass is running are folded into one follow-up pass.
   */
  dispatch(): Promise<void> {
    if (this.dispatching) {
      this.dispatchAgain = true;
      return this.dispatching;
    }
    this.dispatching = (async () => {
      try {
        do {
          this.dispatchAgain = false;
          await this.dispatchPass();
        } while (this.dispatchAgain);
      } finally {
        this.dispatching = null;
      }
    })();
    return this.dispatching;
  }

  /** Re-run dispatch on a timer and whenever the gateway reports new capacity. */
  start(gateway?: Pick<NodeGateway, 'on'>, intervalMs = 2_000): void {
    if (this.timer) return;
    const run = () => void this.dispatch().catch((err) => log.error(`Dispatch failed: ${err}`));
    // The timer is the safety net: it also picks up devices freed by lease expiry.
    this.timer = setInterval(run, intervalMs);
    this.timer.unref();
    gateway?.on('inventory', run);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async dispatchPass(): Promise<void> {
    for (const id of await this.queue.timeOutOverdue()) this.settled.emit(id);

    for (const { id, organizationId } of await this.queue.requeueAbandoned(this.abandonedClaimMs)) {
      // The dead process may have leased a device without recording it; give it back.
      const held = await this.leases.findActiveByOwner(organizationId, { type: 'session', id });
      // Never handed to the client, so nothing of its session is on the device to clean.
      if (held) {
        await this.leases.release(held.lease.id, held.lease.fencingToken, 'abandoned', {
          cleanup: false,
        });
      }
      log.warn(`Session ${id}: abandoned claim returned to the queue`);
    }

    const tried: string[] = [];
    for (;;) {
      const request = await this.queue.claimNext(tried);
      if (!request) return;
      tried.push(request.id);
      await this.serve(request);
    }
  }

  private async serve(request: SessionRequest): Promise<void> {
    const capabilities = request.capabilities;
    let selectors;
    try {
      selectors = parseSelectors(capabilities);
    } catch (err) {
      // Queued before selectors were checked at create: fail it rather than match any device.
      if (!(err instanceof SelectorError)) throw err;
      if (await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', err.message)) {
        this.settled.emit(request.id);
      }
      return;
    }
    const acquired = await this.leases.acquire({
      owner: { type: 'session', id: request.id },
      // Only devices of the organisation that made the request.
      organizationId: request.organizationId,
      ttlMs: request.leaseTtlMs,
      ...selectors,
      creator:
        request.createdByType && request.createdById
          ? { type: request.createdByType, id: request.createdById }
          : null,
      reservedBy: reservationOwnerFor(request),
    });
    if (!acquired) {
      await this.queue.unclaim(request.id);
      return;
    }

    const { lease, device } = acquired;
    // Recording is asked for, never assumed, and never a reason to fail the session.
    let recording: string | null = null;
    let limits: RecordingLimits | null = null;
    if (capabilities['xenon:record'] === true) {
      limits = this.recording?.() ?? null;
      if (!limits) recording = 'unavailable:storage_not_configured';
      else if (!device.nodeId || !this.gateway.supports?.(device.nodeId, RECORDING_CAPABILITY)) {
        limits = null;
        recording = 'unavailable:node_unsupported';
      } else if (
        this.capabilitiesOf &&
        !deviceSupports(await this.capabilitiesOf(device.id), RECORDING_CAPABILITY)
      ) {
        // The Node records, but not this device (an iPhone on a Node without the capture helper).
        limits = null;
        recording = 'unavailable:device_unsupported';
      } else recording = 'on';
    }
    try {
      if (!device.nodeId) throw new CommandError('node_offline', 'device has no owning Node');
      await this.gateway.sendCommand(device.nodeId, {
        commandType: 'lease.grant',
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: this.commandTimeoutMs,
        params: {
          lease_id: lease.id,
          owner_type: lease.ownerType,
          owner_id: lease.ownerId,
          expires_at: lease.expiresAt.toISOString(),
          capabilities,
          ...(limits && {
            recording: {
              max_size: limits.maxSize,
              max_bytes: limits.maxBytes,
              max_seconds: limits.maxSeconds,
            },
          }),
        },
      });
    } catch (err) {
      // Releasing is safe even when the Node may have applied the grant: the next lease on
      // this device carries a larger fencing token, which makes the Node drop this one.
      const reason = err instanceof CommandError ? err.code : 'internal_error';
      // The client never received this lease, so no session touched the device: no cleanup.
      await this.leases.release(lease.id, lease.fencingToken, `grant_failed:${reason}`, {
        cleanup: false,
      });
      // Only a failure the Node reported after trying the device counts against the device;
      // an unreachable or unresponsive Node says nothing about it.
      if (reason === 'failed') {
        await this.deviceAdmin?.recordGrantFailure(device.id, (err as Error).message);
      }
      const state = await this.queue.recordFailedGrant(request.id, reason, this.maxGrantAttempts);
      log.warn(
        `Session ${request.id}: Node did not accept the lease (${(err as Error).message}); ${state}`,
      );
      if (state === 'FAILED') this.settled.emit(request.id);
      return;
    }

    await this.queue.markAllocated(request.id, lease.id, recording);
    await this.deviceAdmin?.recordGrantSuccess(device.id);
    await this.history?.started(request.id, capabilities, acquired, request.organizationId, {
      recording: recording === 'on',
    });
    log.info(`Session ${request.id} allocated device ${device.udid} (token ${lease.fencingToken})`);
    this.settled.emit(request.id);
  }

  /** Wait for a queued request to leave the queue, without holding anything in memory. */
  private async waitUntilServed(
    sessionId: string,
    orgId: string,
    waitMs: number,
  ): Promise<SessionOutcome> {
    const until = Date.now() + waitMs;
    for (;;) {
      const outcome = (await this.get(sessionId, orgId))!;
      const remaining = until - Date.now();
      if (outcome.status !== 'QUEUED' || remaining <= 0) return outcome;
      // Woken at once when this process settles the request; the timeout covers a request
      // settled by another Hub process.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(remaining, 500));
        const wake = () => done();
        this.settled.once(sessionId, wake);
        const settled = this.settled;
        function done() {
          clearTimeout(timer);
          settled.off(sessionId, wake);
          resolve();
        }
      });
    }
  }
}

/**
 * Whose reservations a request may use: the caller's own, found automatically (create() has refused
 * a user naming anyone else's). A request of the bootstrap key uses the owner its
 * `xenon:reservedBy` names, read from the stored request so it holds after a Hub restart.
 */
function reservationOwnerFor(request: SessionRequest): string | undefined {
  if (request.createdByType === 'bootstrap') {
    const named = asString(request.capabilities['xenon:reservedBy']);
    if (named !== undefined) return named;
  }
  return request.createdById ?? undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toRecording(stored: string): SessionRecording {
  const [state, reason] = stored.split(':');
  return state === 'on' ? { state: 'on' } : { state: 'unavailable', reason };
}

function toAllocated(
  sessionId: string,
  held: AcquireResult,
  recording: string | null,
): AllocatedSession {
  return {
    ...(recording && { recording: toRecording(recording) }),
    status: 'ALLOCATED',
    sessionId,
    leaseId: held.lease.id,
    fencingToken: held.lease.fencingToken.toString(),
    expiresAt: held.lease.expiresAt.toISOString(),
    device: {
      id: held.device.id,
      udid: held.device.udid,
      nodeId: held.device.nodeId!,
      platform: held.device.platform,
      sdk: held.device.sdk,
    },
  };
}
