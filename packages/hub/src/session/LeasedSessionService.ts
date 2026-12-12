import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { createLogger } from '@xenon-device-management/core';
import type { SessionCreator } from '../auth/sessionOwnership';
import type { AcquireResult, LeaseService, LeasedDevice } from '../lease/LeaseService';
import { LeaseNotHeldError, MAX_GROUP_SIZE, TeamQuotaError } from '../lease/LeaseService';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { DeviceAdminService } from '../device/DeviceAdminService';
import type { DeviceCleanupService } from '../device/DeviceCleanupService';
import type { Principal } from '../auth/principal';
import { withoutCommandSecrets } from '../automation/commandAddress';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf, SYSTEM_ACTOR } from '../audit/context';
import type { ClaimedRequest, SessionQueue, SessionRequest } from './SessionQueue';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import {
  parseSelectors,
  SelectorError,
  TeamRequiredError,
  type SelectionCheck,
} from '../device/selection';
import { SdkLeaseError, type SdkLeaseService } from '../lease/SdkLeaseService';
import type { SessionHistory, SessionResult, SessionSummary } from './SessionHistory';
import { defaultVariant, testRefOf } from '../testcases/identity';
import type { TestCaseService } from '../testcases/TestCaseService';
import { LIBRARY_APP_CAPABILITY, libraryAppOf, type LibraryAppBinding } from './sessionApp';
import {
  ATTR,
  countSessionStart,
  inboundContext,
  platformLabel,
  recordLeaseSessionCreate,
  traceparentOf,
} from '../telemetry/tracing';

/** Lapsed sessions closed per dispatch pass. */
const LAPSED_BATCH = 50;
const log = createLogger('LeasedSessionService');

/**
 * Session allocation on the v1 path. Every request is stored in the session queue first and
 * served in priority then arrival order: a Postgres lease decides ownership, then the owning
 * Node is told over the Node gateway. A request that finds no device waits in the database,
 * so it survives a Hub restart.
 */

export interface AllocatedSession {
  status: 'ALLOCATED';
  sessionId: string;
  leaseId: string;
  /** Decimal string: a 64-bit value that must not pass through a JSON number. */
  fencingToken: string;
  expiresAt: string;
  device: {
    id: string;
    udid: string;
    nodeId: string;
    platform: string | null;
    sdk: string | null;
    /** `real`, `emulator` or `simulator`, as the Node reported it (docs/adr/0039). */
    deviceType?: string;
  };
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
  /** Bits per second of an Android recording's encoder (an older Node ignores it). */
  bitRate: number;
}

export interface QueuedSession {
  status: 'QUEUED';
  sessionId: string;
  /** Requests ahead of this one, in the fair line (ADR-0056). */
  position: number;
  deadlineAt: string;
  /** `team_limit`: its team holds all the devices it may, so it waits for one to be given back. */
  waitingFor?: 'team_limit';
}

export interface SettledSession {
  /** EXPIRED: it was allocated and its lease ran out without being renewed. */
  status: 'FAILED' | 'TIMED_OUT' | 'CANCELLED' | 'ENDED' | 'EXPIRED';
  sessionId: string;
  reason: string | null;
}

export type SessionOutcome = AllocatedSession | QueuedSession | SettledSession;

/** One device a multi-device request asks for (ADR-0022). */
export interface GroupMemberRequest {
  /** Names the member within its group, e.g. `caller`; unique in the group. */
  role: string;
  capabilities: Record<string, unknown>;
}

/**
 * A multi-device request: every member is a session of its own (its id is the lease owner, as
 * for any session) and all of them share one status, because they are granted, renewed and ended
 * together.
 */
export interface SessionGroupOutcome {
  groupId: string;
  status: SessionOutcome['status'];
  /** While QUEUED: requests ahead of the group, and when it gives up. */
  position?: number;
  deadlineAt?: string;
  reason?: string | null;
  members: (SessionOutcome & { role: string })[];
}

/** A group request that is malformed: wrong member count, a bad or repeated role. */
export class GroupRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GroupRequestError';
  }
}

const ROLE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const MANUAL_NOT_ALLOWED = 'manual_not_allowed';

/**
 * A manual session asked for by something other than a person signed in on the dashboard or
 * with their own key, or on a request that could run a test (a group, an SDK lease). A tester's
 * take control is a person's; machines run tests, and their sessions stay test sessions.
 */
export class ManualNotAllowedError extends Error {
  readonly code = MANUAL_NOT_ALLOWED;
  constructor(message = 'Only a person taking control of one device may start a manual session') {
    super(message);
    this.name = 'ManualNotAllowedError';
  }
}

/**
 * The 400 body for a create route that can never be manual (a session group, an SDK lease) when
 * its body asks for it, or null: refused, never silently created as a test.
 */
export function manualRefusal(
  body: unknown,
  what: string,
): { error: typeof MANUAL_NOT_ALLOWED; message: string } | null {
  if ((body as { manual?: unknown } | null | undefined)?.manual !== true) return null;
  return { error: MANUAL_NOT_ALLOWED, message: `${what} cannot be a manual session` };
}

/** Only a user, signed in by cookie or by a key they own; an unknown `via` is refused. */
function mayStartManual(principal: Pick<Principal, 'actor'> & Partial<Pick<Principal, 'via'>>) {
  return principal.actor.type === 'user' && (principal.via === 'cookie' || principal.via === 'key');
}

export interface CreateSessionOptions {
  /** Lease length once a device is granted; the client renews before it runs out. */
  ttlMs?: number;
  /** How long the request may wait in the queue. */
  queueTimeoutMs?: number;
  priority?: number;
  /** Hold the call open this long for a queued request to get its device. */
  waitMs?: number;
  /**
   * The request's W3C trace context (ADR-0040). Given by the v1 routes only: the queue then
   * traces the session (`xenon.session.create` when it settles, `xenon.session` when it ends).
   * /wd/hub leaves it out, since it traces its own sessions. An unreadable header is no context,
   * never a refusal.
   */
  trace?: { traceparent?: unknown; tracestate?: unknown };
  /**
   * An Appium session (ADR-0032): /wd/hub says so, and it is stored with the request, so every
   * Hub process can tell it from a lease-only session (`originOf`).
   */
  webdriver?: boolean;
  /**
   * The library build the session names, already resolved by the Hub
   * (`AppLibraryService.resolveForSession`). Stored as `xenon:libraryApp`; its `devices` are the
   * only ones that may be granted. Absent `devices`: any device. Empty: refused.
   */
  libraryApp?: LibraryAppBinding;
  /**
   * The dashboard's take control: a single-device lease-only session whose history row starts
   * unkept, sends no webhooks and is never analysed. Only a person may ask for it.
   */
  manual?: boolean;
}

/** How long `end` waits for the pass that offers the freed device before answering anyway. */
const END_DISPATCH_WAIT_MS = 500;

/** The stored form of a request's trace context, or undefined when the queue does not trace it. */
function traceOf(options: CreateSessionOptions): { traceParent: string | null } | undefined {
  if (!options.trace) return undefined;
  return {
    traceParent: traceparentOf(inboundContext(options.trace.traceparent, options.trace.tracestate)),
  };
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
  /**
   * When given, a request naming a test and a build that never gets a device leaves a `not_run`
   * attempt.
   */
  testCases?: Pick<TestCaseService, 'notRun'>;
  /** Told when a session's device needs cleaning, so it does not wait for the next sweep. */
  cleanup?: Pick<DeviceCleanupService, 'kick'>;
  /** Where session creation and ends are audited. */
  audit?: AuditSink;
  /**
   * SDK leases (ADR-0030): serves the waiting ones in this queue's line, and says which device a
   * session naming a lease (`xenon:lease`) must take. Without it such a session is refused.
   */
  sdkLeases?: Pick<SdkLeaseService, 'serveQueued' | 'binding'>;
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
  private readonly testCases: LeasedSessionOptions['testCases'];
  private readonly cleanup: LeasedSessionOptions['cleanup'];
  private readonly audit: LeasedSessionOptions['audit'];
  private readonly sdkLeases: LeasedSessionOptions['sdkLeases'];
  private readonly defaultTtlMs: number;
  private readonly defaultQueueTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxGrantAttempts: number;
  private readonly abandonedClaimMs: number;
  private readonly settled = new EventEmitter();
  private dispatching = false;
  /** The pass not yet begun, shared by everyone who has asked since the last one began. */
  private nextPass: Pass | null = null;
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
    this.testCases = options.testCases;
    this.cleanup = options.cleanup;
    this.audit = options.audit;
    this.sdkLeases = options.sdkLeases;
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
    principal: Pick<Principal, 'orgId' | 'actor'> &
      Partial<Pick<Principal, 'keyId' | 'teamId' | 'via'>>,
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
    principal: Pick<Principal, 'orgId' | 'actor'> & Partial<Pick<Principal, 'teamId' | 'via'>>,
    requested: Record<string, unknown>,
    options: CreateSessionOptions,
  ): Promise<SessionOutcome> {
    if (options.manual && (options.webdriver || !mayStartManual(principal))) {
      throw new ManualNotAllowedError();
    }
    // A session inside an SDK lease could run a test. The plugin's `xe:options.leaseId` is
    // translated only on /wd/hub, which is refused above, so `xenon:lease` is the one form here.
    if (
      options.manual &&
      requested['xenon:lease'] !== undefined &&
      requested['xenon:lease'] !== null
    ) {
      throw new ManualNotAllowedError('A session inside an SDK lease cannot be a manual session');
    }
    const orgId = principal.orgId;
    const capabilities = storedCapabilities(requested, options.libraryApp);
    await this.checkRequest(principal, capabilities);
    await this.queue.enqueue({
      id: sessionId,
      organizationId: orgId,
      createdBy: principal.actor,
      capabilities,
      leaseTtlMs: options.ttlMs ?? this.defaultTtlMs,
      queueTimeoutMs: options.queueTimeoutMs ?? this.defaultQueueTimeoutMs,
      priority: options.priority,
      trace: traceOf(options),
      webdriver: options.webdriver,
      manual: options.manual === true,
    });
    await this.dispatch();
    let outcome = (await this.get(sessionId, orgId))!;
    if (outcome.status === 'QUEUED' && options.waitMs && options.waitMs > 0) {
      outcome = await this.waitUntilServed(sessionId, orgId, options.waitMs);
    }
    return outcome;
  }

  /** Refuse, before anything is queued, what could never be served or is not the caller's. */
  private async checkRequest(
    principal: Pick<Principal, 'orgId' | 'actor'> & Partial<Pick<Principal, 'teamId'>>,
    capabilities: Record<string, unknown>,
  ): Promise<void> {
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
    // Malformed, unknown or forbidden selectors are refused here, never queued (ADR-0020). A key
    // limited to a team is held to it, and the request is stored with the team's id (ADR-0038).
    const selectors = parseSelectors(capabilities);
    const checked = await this.selection?.check(
      principal.orgId,
      principal.actor,
      selectors,
      principal.teamId ?? null,
    );
    if (checked && checked.teamId) capabilities['xenon:team'] = checked.teamId;
    // A lease that is not the caller's, or not granted, is refused before anything is queued.
    const lease = leaseOf(capabilities);
    if (lease) {
      const bound = await this.bindLease(principal.orgId, principal.actor, lease);
      requireAppRunsOn(libraryAppOf(capabilities), bound.deviceId);
    }
    // Which team a device is charged to (ADR-0046) depends on its pool, so it can be known
    // before the grant only when the request names its pool or device.
    if (
      !lease &&
      capabilities['xenon:team'] === undefined &&
      (selectors.pool || selectors.udid) &&
      (await this.leases.teamRequired?.(principal.orgId, principal.actor, {
        pool: selectors.pool,
        udid: selectors.udid,
      }))
    ) {
      throw new TeamRequiredError();
    }
  }

  /**
   * Refuse a group that needs more devices of one team than the team's limit (ADR-0046): it
   * could never be granted. Only the members that name a team are charged for certain here.
   */
  private async checkGroupQuota(orgId: string, stored: Record<string, unknown>[]): Promise<void> {
    const wanted = new Map<string, number>();
    for (const caps of stored) {
      const team = caps['xenon:team'];
      if (typeof team === 'string') wanted.set(team, (wanted.get(team) ?? 0) + 1);
    }
    const limits = (await this.leases.teamLimits?.(orgId, [...wanted.keys()])) ?? new Map();
    for (const [team, n] of wanted) {
      const limit = limits.get(team);
      if (limit !== undefined && n > limit) {
        throw new GroupRequestError(
          `the group needs ${n} devices of one team, more than its device limit of ${limit}`,
        );
      }
    }
  }

  /** The device a session on an SDK lease must take; throws SdkLeaseError when it cannot. */
  private bindLease(
    orgId: string,
    creator: { type: string; id: string } | null,
    lease: { id: string; member?: number },
  ) {
    if (!this.sdkLeases) {
      throw new SdkLeaseError(400, 'bad_request', 'This Hub serves no SDK leases');
    }
    return this.sdkLeases.binding(orgId, creator, lease.id, lease.member);
  }

  /**
   * What a stored request asks of its device: its selectors, the devices its library app can run
   * on, and for a session on an SDK lease the lease member's device alone, reserved for that
   * lease. Throws SelectorError or SdkLeaseError when it can no longer be served.
   */
  private async criteriaFor(request: SessionRequest) {
    const selectors = parseSelectors(request.capabilities);
    const creator =
      request.createdByType && request.createdById
        ? { type: request.createdByType, id: request.createdById }
        : null;
    const app = storedLibraryApp(request.capabilities);
    const lease = leaseOf(request.capabilities);
    if (!lease) {
      return {
        ...selectors,
        creator,
        reservedBy: reservationOwnerFor(request),
        // An empty list stays a restriction: the lease query then matches no device.
        ...(app?.devices !== undefined && { deviceIds: app.devices }),
      };
    }
    const bound = await this.bindLease(request.organizationId, creator, lease);
    requireAppRunsOn(app, bound.deviceId);
    return {
      ...selectors,
      creator,
      deviceIds: [bound.deviceId],
      reservedBy: bound.leaseId,
      reservedByType: 'sdk_lease' as const,
    };
  }

  /**
   * Ask for several devices at once (ADR-0022): every member gets its own device, or none does.
   * The group waits in the queue as one request; while it waits, the free devices it could use
   * are held back from requests behind it, so it is never starved by smaller ones.
   */
  async createGroup(
    principal: Pick<Principal, 'orgId' | 'actor'> & Partial<Pick<Principal, 'keyId' | 'teamId'>>,
    members: GroupMemberRequest[],
    options: CreateSessionOptions = {},
  ): Promise<SessionGroupOutcome> {
    const groupId = randomUUID();
    return audited(
      this.audit,
      {
        orgId: principal.orgId,
        action: 'session.create',
        actor: actorOf(principal),
        target: { type: 'session_group', id: groupId },
      },
      () => this.createSessionGroup(groupId, principal, members, options),
      (outcome) => ({
        detail: {
          status: outcome.status,
          members: outcome.members.length,
          udids:
            outcome.status === 'ALLOCATED'
              ? outcome.members
                  .map((m) => (m.status === 'ALLOCATED' ? m.device.udid : ''))
                  .join(',')
              : null,
        },
      }),
    );
  }

  private async createSessionGroup(
    groupId: string,
    principal: Pick<Principal, 'orgId' | 'actor'> & Partial<Pick<Principal, 'teamId'>>,
    members: GroupMemberRequest[],
    options: CreateSessionOptions,
  ): Promise<SessionGroupOutcome> {
    if (!Array.isArray(members) || members.length < 1 || members.length > MAX_GROUP_SIZE) {
      throw new GroupRequestError(`devices must list 1 to ${MAX_GROUP_SIZE} members`);
    }
    const roles = new Set<string>();
    for (const member of members) {
      if (typeof member?.role !== 'string' || !ROLE.test(member.role)) {
        throw new GroupRequestError(
          'each member needs a role: letters, digits, "_", "." or "-", up to 64 characters',
        );
      }
      if (roles.has(member.role)) throw new GroupRequestError(`role ${member.role} is repeated`);
      roles.add(member.role);
      const caps = member.capabilities ?? {};
      if (typeof caps !== 'object' || Array.isArray(caps)) {
        throw new GroupRequestError(`capabilities of ${member.role} must be an object`);
      }
    }
    // Checked as stored, so a team the check settles is the one the member is served with.
    const stored = members.map((m) => storedCapabilities(m.capabilities ?? {}, options.libraryApp));
    for (const caps of stored) await this.checkRequest(principal, caps);
    await this.checkGroupQuota(principal.orgId, stored);
    await this.queue.enqueueGroup({
      groupId,
      organizationId: principal.orgId,
      createdBy: principal.actor,
      members: members.map((m, i) => ({
        id: randomUUID(),
        role: m.role,
        capabilities: stored[i],
      })),
      leaseTtlMs: options.ttlMs ?? this.defaultTtlMs,
      queueTimeoutMs: options.queueTimeoutMs ?? this.defaultQueueTimeoutMs,
      priority: options.priority,
      trace: traceOf(options),
    });
    await this.dispatch();
    let outcome = (await this.getGroup(groupId, principal.orgId))!;
    if (outcome.status === 'QUEUED' && options.waitMs && options.waitMs > 0) {
      // The lead settles with the whole group; read the group once it has.
      await this.waitUntilServed(outcome.members[0].sessionId, principal.orgId, options.waitMs);
      outcome = (await this.getGroup(groupId, principal.orgId))!;
    }
    return outcome;
  }

  /**
   * Current state of a multi-device request, or null when the id is unknown or the group belongs
   * to another organisation than `orgId`.
   */
  async getGroup(groupId: string, orgId: string): Promise<SessionGroupOutcome | null> {
    for (let attempt = 0; ; attempt++) {
      const rows = await this.queue.groupMembers(groupId, orgId);
      if (!rows.length) return null;
      const members: SessionGroupOutcome['members'] = [];
      for (const row of rows) {
        const outcome = await this.get(row.id, orgId);
        if (outcome) members.push({ role: row.groupRole ?? '', ...outcome });
      }
      // Members move together; a read that raced one transition sees them differ: read again.
      const status = members[0].status;
      if (members.some((m) => m.status !== status) && attempt < 2) continue;
      const lead = members[0];
      return {
        groupId,
        status,
        ...(lead.status === 'QUEUED' && {
          position: lead.position,
          deadlineAt: lead.deadlineAt,
          ...(lead.waitingFor && { waitingFor: lead.waitingFor }),
        }),
        ...('reason' in lead && { reason: lead.reason }),
        members,
      };
    }
  }

  /** Who created the group (as `creatorOf`), or null when unknown or of another organisation. */
  async creatorOfGroup(groupId: string, orgId: string): Promise<SessionCreator | null> {
    const [lead] = await this.queue.groupMembers(groupId, orgId);
    return lead ? { createdByType: lead.createdByType, createdById: lead.createdById } : null;
  }

  /** Extend every lease of the group at once; null when it is no longer held. */
  async renewGroup(groupId: string, orgId: string, ttlMs?: number): Promise<string | null> {
    const [lead] = await this.queue.groupMembers(groupId, orgId);
    return lead ? this.renew(lead.id, orgId, ttlMs) : null;
  }

  /** Cancel a waiting group, or end every member's session. False when nothing was left. */
  async endGroup(
    groupId: string,
    orgId: string,
    reason = 'session_ended',
    result: SessionResult = 'success',
  ): Promise<boolean> {
    const [lead] = await this.queue.groupMembers(groupId, orgId);
    return lead ? this.end(lead.id, orgId, reason, result) : false;
  }

  /** The ids of a request's sessions: itself, or every member of its group. */
  private async sessionsOf(
    request: Pick<SessionRequest, 'id' | 'groupId' | 'organizationId'>,
  ): Promise<string[]> {
    if (!request.groupId) return [request.id];
    return (await this.queue.groupMembers(request.groupId, request.organizationId)).map(
      (m) => m.id,
    );
  }

  /** A request's rows: itself, or every member of its group. */
  private async requestsOf(request: SessionRequest): Promise<SessionRequest[]> {
    if (!request.groupId) return [request];
    return this.queue.groupMembers(request.groupId, request.organizationId);
  }

  /**
   * Write a lease-only request's `xenon.session.create` span and count its start (ADR-0040), once,
   * by whoever settled it. Returns the context its session's span is parented by at its end.
   * Nothing for /wd/hub (it traces its own) or an SDK lease. Tracing never fails a request.
   */
  private traceSettled(
    request: SessionRequest,
    outcome: 'ALLOCATED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED',
    reason: string | null,
    device?: LeasedDevice,
  ): string | null {
    if (!request.traced || request.kind !== 'session') return null;
    try {
      // A client's platformName is free text (and may not be a string): the span gets the same
      // bounded label as the metrics, never what the client wrote.
      const asked = device?.platform ?? request.capabilities.platformName;
      const platform = platformLabel(typeof asked === 'string' ? asked : null);
      const parent = recordLeaseSessionCreate({
        traceParent: request.traceParent,
        queuedAt: request.queuedAt,
        outcome,
        reason,
        attributes: {
          [ATTR.SESSION_ID]: request.id,
          [ATTR.ORG_ID]: request.organizationId,
          [ATTR.DEVICE_PLATFORM]: platform,
          ...(device && { [ATTR.DEVICE_UDID]: device.udid }),
        },
      });
      // A cancel is the client's choice, not a start that failed: it is not counted.
      if (outcome !== 'CANCELLED') {
        countSessionStart(
          platform,
          outcome === 'ALLOCATED' ? 'started' : 'failed',
          Math.max(0, Date.now() - request.queuedAt.getTime()),
          'lease',
        );
      }
      return parent;
    } catch (err) {
      log.warn(`Session ${request.id}: could not trace its create (${(err as Error).message})`);
      return null;
    }
  }

  /** `traceSettled` for every row of a request, read again: a group settles together. */
  private async traceSettledAll(
    request: SessionRequest,
    outcome: 'FAILED' | 'TIMED_OUT' | 'CANCELLED',
  ): Promise<void> {
    const rows = await this.requestsOf(request).catch(() => [request]);
    for (const row of rows) this.traceSettled(row, outcome, row.failureReason);
  }

  /**
   * Requests that settled without a device (timed out, refused, cancelled): each test they name
   * in a build leaves a `not_run` attempt (docs/superpowers/specs/2026-12-06-test-case-results-design.md),
   * decided once per test for all the rows given, so a group's members count once. Never for an
   * SDK lease's place in line or a manual session, and never a reason to fail what settled them.
   */
  private async settledWithoutGrant(rows: SessionRequest[]): Promise<void> {
    if (!this.testCases) return;
    const decided = new Set<string>();
    for (const row of rows) {
      if (row.kind !== 'session' || row.manual) continue;
      const { ref } = testRefOf(row.capabilities);
      if (!ref) continue;
      const build = requestedBuild(row.capabilities);
      // As the request asked: a later grant of the same platform is then the next attempt.
      const platform = requestedPlatform(row.capabilities);
      const key = JSON.stringify([
        row.organizationId,
        build,
        ref.testCase,
        ref.variant ?? defaultVariant(platform),
      ]);
      if (decided.has(key)) continue;
      decided.add(key);
      try {
        await this.testCases.notRun(row.organizationId, build, platform, ref, row.queuedAt);
      } catch (err) {
        // A raw query's Postgres code (55P03 for a held test key) is under `meta`, Prisma's outside.
        const e = err as { code?: string; meta?: { code?: string } };
        const code = e.meta?.code ?? e.code ?? (err as Error).name;
        log.warn(`Session ${row.id}: could not record its test as not run (${code})`);
      }
    }
  }

  /**
   * Close an allocated request whose lease is gone: the request EXPIRED, each session failed
   * with `lease expired`, audited as the Hub's. Done once, by whoever moves the request first.
   * A group member is gone when any member's lease is (ADR-0022): the group ends with it.
   */
  private async closeLapsed(
    request: Pick<SessionRequest, 'id' | 'groupId' | 'organizationId'>,
  ): Promise<void> {
    if (!(await this.queue.finish(request.id, ['ALLOCATED'], 'EXPIRED', 'lease expired'))) return;
    for (const id of await this.sessionsOf(request)) {
      await this.history?.ended(id, 'failed', 'lease expired');
      await this.audit?.record({
        orgId: request.organizationId,
        action: 'session.end',
        actor: SYSTEM_ACTOR,
        target: { type: 'session', id },
        detail: { reason: 'lease expired', result: 'failed' },
      });
    }
  }

  /**
   * Close sessions whose lease ran out with nobody asking about them: a /wd/hub session after a
   * Hub restart (its client and tunnel lived in the old process) or a REST client that went
   * away. Without this their rows would stay `running`; `get` closes them only when polled.
   * Bounded per pass; the next pass takes the rest.
   */
  private async closeLapsedSessions(): Promise<void> {
    for (const request of await this.queue.allocatedWithoutLease(LAPSED_BATCH)) {
      await this.closeLapsed(request);
    }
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
      await this.closeLapsed(request);
      return { status: 'EXPIRED', sessionId, reason: 'lease expired' };
    }
    if (request.state === 'QUEUED' || request.state === 'DISPATCHING') {
      return {
        status: 'QUEUED',
        sessionId,
        position: (await this.queue.positionOf(sessionId)) ?? 0,
        deadlineAt: request.deadlineAt.toISOString(),
        ...(request.waitingFor && { waitingFor: request.waitingFor }),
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
    const origin = await this.originOf(sessionId, orgId);
    return origin ? { createdByType: origin.createdByType, createdById: origin.createdById } : null;
  }

  /**
   * Who created the session and whether it is an Appium session of /wd/hub (ADR-0032), in one
   * read; null when unknown or of another organisation.
   */
  async originOf(
    sessionId: string,
    orgId: string,
  ): Promise<(SessionCreator & { webdriver: boolean }) | null> {
    const request = await this.queue.get(sessionId, orgId);
    return request
      ? {
          createdByType: request.createdByType,
          createdById: request.createdById,
          webdriver: request.webdriver === true,
        }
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
    said = 'session_ended',
    result: SessionResult = 'success',
  ): Promise<boolean> {
    // Kept with the history, the lease and the audit trail: never with a command address in it.
    const reason = withoutCommandSecrets(said);
    const audit = (outcome: 'success' | 'failure', detail: Record<string, string | null>) =>
      this.audit?.record({
        orgId,
        action: 'session.end',
        target: { type: 'session', id: sessionId },
        outcome,
        ...(outcome === 'failure' ? { reason: 'no such session, or nothing left to end' } : {}),
        detail: { reason: reason.slice(0, 100), result, ...detail },
      });
    const request = await this.queue.get(sessionId, orgId);
    if (!request) {
      await audit('failure', {});
      return false;
    }
    // For a group member, everything below applies to the whole group (ADR-0022). A request the
    // queue is serving right now (DISPATCHING) is still waiting: its client has no lease of it.
    // Whoever is serving it finds it can no longer record the grant, and gives the lease back.
    if (await this.queue.finish(sessionId, ['QUEUED', 'DISPATCHING'], 'CANCELLED', reason)) {
      await this.releaseCancelled(request).catch((err) =>
        log.warn(`Session ${sessionId}: its lease is left to run out (${err.message})`),
      );
      if (request.traced)
        await this.traceSettledAll({ ...request, failureReason: reason }, 'CANCELLED');
      // Also how /wd/hub gives up on a request no device served in time (`no_device`).
      await this.settledWithoutGrant(await this.requestsOf(request).catch(() => [request]));
      for (const id of await this.sessionsOf(request)) this.settled.emit(id);
      await audit('success', { state: 'CANCELLED' });
      return true;
    }
    const held: AcquireResult[] = [];
    for (const id of await this.sessionsOf(request)) {
      const lease = await this.leases.findActiveByOwner(orgId, { type: 'session', id });
      if (lease) held.push(lease);
    }
    if (!held.length) {
      await audit('failure', {});
      return false;
    }
    for (const { lease, device } of held) {
      if (!device.nodeId) continue;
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
    // Settle the request and its sessions before releasing the lease. The other way round, a
    // poll (`get`) landing in between saw an allocated request with no lease, closed it as
    // `lease expired` and filed the session failed, so the client's own result was lost. The
    // history row is closed here too: once the request is ENDED nothing else would close it
    // (the lapsed pass takes ALLOCATED requests only), so a release that throws must not skip
    // it. A crash or a failed release after this leaves the lease to run out on its own.
    const finished = await this.queue.finish(sessionId, ['ALLOCATED'], 'ENDED', reason, result);
    for (const id of await this.sessionsOf(request)) {
      await this.history?.ended(id, result, reason);
    }
    // Releasing one lease of a group releases all of them.
    const released = await this.leases.release(
      held[0].lease.id,
      held[0].lease.fencingToken,
      reason,
    );
    // Neither moved here: something else (another Hub's pass, another end) closed it first.
    if (finished || released) {
      await audit('success', {
        state: 'ENDED',
        udid: held.map((h) => h.device.udid).join(','),
      });
    } else {
      await audit('failure', { reason: 'already ended' });
    }
    this.cleanup?.kick();
    // A device just came free (or will once cleaned): someone may be waiting for it. The caller
    // needs nothing from that, so it waits only briefly, never for a long queue to be served.
    await atMost(
      END_DISPATCH_WAIT_MS,
      this.dispatch().catch((err) => log.error(`Dispatch after end failed: ${err}`)),
    );
    return finished || released;
  }

  /**
   * Free what a request just cancelled may already hold. It was being served, and the Hub serving
   * it may never come back to give that up. Its client never got a lease, so no cleanup.
   */
  private async releaseCancelled(request: SessionRequest): Promise<void> {
    for (const id of await this.sessionsOf(request)) {
      const held = await this.leases.findActiveByOwner(request.organizationId, {
        type: 'session',
        id,
      });
      if (!held) continue;
      const { lease } = held;
      await this.leases.release(lease.id, lease.fencingToken, 'cancelled', { cleanup: false });
      return; // one release ends every lease of a group
    }
  }

  /**
   * Serve the queue once: time out overdue requests, then offer each waiting request a device
   * in order. Safe to call from anywhere and from several Hub processes. Resolves when a pass
   * that began after this call has finished; calls made while a pass runs share the next one.
   * A caller never waits for later passes: under load there may always be another.
   */
  dispatch(): Promise<void> {
    const pass = (this.nextPass ??= newPass());
    if (!this.dispatching) void this.runPasses();
    return pass.done;
  }

  /** One pass at a time, for as long as someone has asked for another. */
  private async runPasses(): Promise<void> {
    this.dispatching = true;
    while (this.nextPass) {
      const pass = this.nextPass;
      this.nextPass = null;
      // A failed pass fails its own callers; the next one still runs for theirs.
      await this.dispatchPass().then(pass.resolve, pass.reject);
    }
    this.dispatching = false;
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
    const timedOut = await this.queue.timeOutOverdue();
    for (const row of timedOut) this.traceSettled(row, 'TIMED_OUT', row.failureReason);
    await this.settledWithoutGrant(timedOut);
    for (const row of timedOut) this.settled.emit(row.id);
    // Never in the way of serving the queue: a failure here is retried by the next pass.
    await this.closeLapsedSessions().catch((err) =>
      log.error(`Closing sessions without a lease failed: ${err}`),
    );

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
    // Only what is queued by now: a pass that also took later arrivals might never end. They are
    // the next pass's, whatever their priority.
    const until = await this.queue.passStart();
    for (;;) {
      const request = await this.queue.claimNext(tried, until);
      if (!request) return;
      tried.push(request.id);
      await this.serve(request);
    }
  }

  private async serve(request: ClaimedRequest): Promise<void> {
    // A waiting SDK lease keeps its place in this line (ADR-0030); its own service serves it.
    if (request.kind === 'sdk_lease') {
      if (this.sdkLeases) return this.sdkLeases.serveQueued(request);
      await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', 'no SDK lease service');
      return;
    }
    if (request.groupId) return this.serveGroup(request);
    const capabilities = request.capabilities;
    let criteria;
    try {
      criteria = await this.criteriaFor(request);
    } catch (err) {
      // Queued before selectors were checked at create, or its lease has ended since: fail it
      // rather than match any device.
      if (!(err instanceof SelectorError) && !(err instanceof SdkLeaseError)) throw err;
      if (await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', err.message)) {
        this.traceSettled(request, 'FAILED', err.message);
        await this.settledWithoutGrant([request]);
        this.settled.emit(request.id);
      }
      return;
    }
    let acquired;
    try {
      acquired = await this.leases.acquire({
        owner: { type: 'session', id: request.id },
        // Only devices of the organisation that made the request.
        organizationId: request.organizationId,
        ttlMs: request.leaseTtlMs,
        ...criteria,
        // Free devices a waiting group ahead of this request is holding are its, not ours; so is
        // the team capacity a group ahead waits for (ADR-0046).
        excludeDeviceIds: await this.queue.heldAhead(request.id),
        heldTeams: await this.queue.heldTeamsAhead(request.id),
      });
    } catch (err) {
      // Its team holds all the devices it may (ADR-0046): it keeps its place and is passed by,
      // holding nothing, until one of the team's devices is given back.
      if (err instanceof TeamQuotaError) {
        await this.queue.unclaim(request.id, 'team_limit');
        return;
      }
      // A team limit set since it was queued makes its team ambiguous: it must name one.
      if (err instanceof TeamRequiredError) {
        if (await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', err.message)) {
          this.traceSettled(request, 'FAILED', err.message);
          await this.settledWithoutGrant([request]);
          this.settled.emit(request.id);
        }
        return;
      }
      throw err;
    }
    if (!acquired) {
      await this.queue.unclaim(request.id);
      return;
    }

    const { lease, device } = acquired;
    // Cancelled since it was claimed: the Node is never told, so nothing starts on the device.
    if (!(await this.stillClaimed(request))) {
      await this.leases.release(lease.id, lease.fencingToken, 'request_withdrawn', {
        cleanup: false,
      });
      return;
    }
    const { recording, limits } = await this.recordingFor(capabilities, device);
    try {
      await this.grant(acquired, capabilities, limits);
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
        `Session ${request.id}: Node did not accept the lease (${(err as Error).message}); ${state ?? 'no longer waiting'}`,
      );
      if (state === 'FAILED') {
        this.traceSettled(request, 'FAILED', `grant_failed:${reason}`);
        await this.settledWithoutGrant([request]);
        this.settled.emit(request.id);
      }
      return;
    }

    const moved = await this.queue.markAllocated(request.id, lease.id, recording);
    await this.deviceAdmin?.recordGrantSuccess(device.id);
    // Cancelled while it was served, or its claim was returned to the queue: not ours any more.
    if (!moved) {
      await this.withdraw([acquired], 'request_withdrawn');
      return;
    }
    const traceParent = this.traceSettled(request, 'ALLOCATED', null, device);
    await this.history?.started(request.id, capabilities, acquired, request.organizationId, {
      recording: recording === 'on',
      traceParent,
      manual: request.manual,
      // Asking for a recording is asking to keep evidence, whether or not one can be made.
      keptReason: request.manual && capabilities['xenon:record'] === true ? 'recording' : null,
    });
    await this.closeIfAlreadyOver(request.id, request.organizationId);
    log.info(`Session ${request.id} allocated device ${device.udid} (token ${lease.fencingToken})`);
    this.settled.emit(request.id);
  }

  /**
   * Serve a claimed group: all members' devices in one grant, or none and a hold on what was
   * free (ADR-0022). Every Node is told; if any refuses, every lease is given back.
   */
  private async serveGroup(request: ClaimedRequest): Promise<void> {
    const members = request.members;
    const settle = () => {
      for (const m of members) this.settled.emit(m.id);
    };
    // The group failed without its devices: its tests never ran.
    const settleFailed = async () => {
      await this.settledWithoutGrant(members);
      settle();
    };
    const criteria: Awaited<ReturnType<LeasedSessionService['criteriaFor']>>[] = [];
    try {
      for (const m of members) criteria.push(await this.criteriaFor(m));
    } catch (err) {
      if (!(err instanceof SelectorError) && !(err instanceof SdkLeaseError)) throw err;
      if (await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', err.message)) {
        for (const m of members) this.traceSettled(m, 'FAILED', err.message);
        await settleFailed();
      }
      return;
    }
    let result;
    try {
      result = await this.leases.acquireGroup({
        organizationId: request.organizationId,
        ttlMs: request.leaseTtlMs,
        excludeDeviceIds: await this.queue.heldAhead(request.id),
        heldTeams: await this.queue.heldTeamsAhead(request.id),
        members: members.map((m, i) => ({
          owner: { type: 'session', id: m.id },
          ...criteria[i],
        })),
      });
    } catch (err) {
      if (!(err instanceof TeamRequiredError)) throw err;
      if (await this.queue.finish(request.id, ['DISPATCHING'], 'FAILED', err.message)) {
        for (const m of members) this.traceSettled(m, 'FAILED', err.message);
        await settleFailed();
      }
      return;
    }
    if (!result.granted) {
      // Over a team's device limit (ADR-0046), `partial` is empty: the group holds no device. If
      // it could ever fit, it keeps its teams' capacity (`teams`), so later requests of the same
      // team cannot starve it; one that never fits keeps nothing.
      await this.queue.hold(request.groupId!, result.partial, result.teams);
      await this.queue.unclaim(request.id, result.quota ? 'team_limit' : null);
      return;
    }

    const granted = result.granted;
    if (!(await this.stillClaimed(request))) {
      const [{ lease }] = granted;
      await this.leases.release(lease.id, lease.fencingToken, 'request_withdrawn', {
        cleanup: false,
      });
      return;
    }
    const recordings: (string | null)[] = [];
    const accepted: AcquireResult[] = [];
    let failure: { err: unknown; device: LeasedDevice } | null = null;
    for (const [i, held] of granted.entries()) {
      const { recording, limits } = await this.recordingFor(members[i].capabilities, held.device);
      recordings.push(recording);
      try {
        await this.grant(held, members[i].capabilities, limits);
        accepted.push(held);
      } catch (err) {
        failure = { err, device: held.device };
        break;
      }
    }
    if (failure) {
      const reason = failure.err instanceof CommandError ? failure.err.code : 'internal_error';
      await this.endAtNodes(accepted, `group_grant_failed:${reason}`);
      // One release ends every lease of the group; the client never received any of them.
      await this.leases.release(
        granted[0].lease.id,
        granted[0].lease.fencingToken,
        `grant_failed:${reason}`,
        { cleanup: false },
      );
      if (reason === 'failed') {
        await this.deviceAdmin?.recordGrantFailure(
          failure.device.id,
          (failure.err as Error).message,
        );
      }
      // Keep its claim on the devices it just gave back, so a request behind it cannot take them
      // before the group's next attempt.
      await this.queue.hold(
        request.groupId!,
        granted.map((g) => g.device.id),
      );
      const state = await this.queue.recordFailedGrant(request.id, reason, this.maxGrantAttempts);
      log.warn(
        `Group ${request.groupId}: a Node did not accept its lease (${(failure.err as Error).message}); ${state ?? 'no longer waiting'}`,
      );
      if (state === 'FAILED') {
        for (const m of members) this.traceSettled(m, 'FAILED', `grant_failed:${reason}`);
        await settleFailed();
      }
      return;
    }

    const moved = await this.queue.markAllAllocated(
      members.map((m, i) => ({
        id: m.id,
        leaseId: granted[i].lease.id,
        recording: recordings[i],
      })),
    );
    for (const { device } of granted) await this.deviceAdmin?.recordGrantSuccess(device.id);
    // Members move together, so none moved: cancelled or returned to the queue while served.
    if (!moved.length) {
      await this.withdraw(granted, 'request_withdrawn');
      return;
    }
    for (const [i, m] of members.entries()) {
      const traceParent = this.traceSettled(m, 'ALLOCATED', null, granted[i].device);
      await this.history?.started(m.id, m.capabilities, granted[i], request.organizationId, {
        recording: recordings[i] === 'on',
        traceParent,
        groupRole: m.groupRole,
      });
      await this.closeIfAlreadyOver(m.id, request.organizationId);
    }
    log.info(`Group ${request.groupId} allocated ${granted.map((g) => g.device.udid).join(', ')}`);
    settle();
  }

  /** Whether the request being served is still this pass's to grant. */
  private async stillClaimed(request: ClaimedRequest): Promise<boolean> {
    const now = await this.queue.get(request.id, request.organizationId);
    return now?.state === 'DISPATCHING';
  }

  /**
   * A session can be ended, or expire, between its grant being recorded and its history being
   * written. That end found no row to close, so close the row now with what it said.
   */
  private async closeIfAlreadyOver(sessionId: string, orgId: string): Promise<void> {
    const now = await this.queue.get(sessionId, orgId);
    if (!now || now.state === 'ALLOCATED') return;
    await this.history?.ended(sessionId, now.endResult ?? 'failed', now.failureReason);
  }

  /**
   * Give back leases the Nodes accepted for a request that can no longer record them. Its client
   * never received them, so no session touched the devices: no cleanup (ADR-0013). `granted` is
   * one lease, or a group's, which one release ends together (ADR-0022).
   */
  private async withdraw(granted: AcquireResult[], reason: string): Promise<void> {
    await this.endAtNodes(granted, reason);
    const [{ lease }] = granted;
    await this.leases.release(lease.id, lease.fencingToken, reason, { cleanup: false });
  }

  /** The Nodes that took a grant drop it now rather than at the next lease's token. */
  private async endAtNodes(accepted: AcquireResult[], reason: string): Promise<void> {
    for (const { lease, device } of accepted) {
      await this.gateway
        .sendCommand(device.nodeId!, {
          commandType: 'lease.end',
          deviceUdid: device.udid,
          fencingToken: lease.fencingToken,
          timeoutMs: this.commandTimeoutMs,
          params: { lease_id: lease.id, reason },
        })
        .catch((err) => log.warn(`Lease ${lease.id}: lease.end not delivered (${err.message})`));
    }
  }

  /** Whether a lease is recorded: asked for, never assumed, never a reason to fail it. */
  private async recordingFor(
    capabilities: Record<string, unknown>,
    device: LeasedDevice,
  ): Promise<{ recording: string | null; limits: RecordingLimits | null }> {
    if (capabilities['xenon:record'] !== true) return { recording: null, limits: null };
    const limits = this.recording?.() ?? null;
    if (!limits) return { recording: 'unavailable:storage_not_configured', limits: null };
    if (!device.nodeId || !this.gateway.supports?.(device.nodeId, RECORDING_CAPABILITY)) {
      return { recording: 'unavailable:node_unsupported', limits: null };
    }
    if (
      this.capabilitiesOf &&
      !deviceSupports(await this.capabilitiesOf(device.id), RECORDING_CAPABILITY)
    ) {
      // The Node records, but not this device (an iPhone on a Node without the capture helper).
      return { recording: 'unavailable:device_unsupported', limits: null };
    }
    return { recording: 'on', limits };
  }

  /** Tell the owning Node about a lease. Throws CommandError when it does not accept it. */
  private async grant(
    { lease, device }: AcquireResult,
    capabilities: Record<string, unknown>,
    limits: RecordingLimits | null,
  ): Promise<void> {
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
            bit_rate: limits.bitRate,
          },
        }),
      },
    });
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

/** Resolves when `work` does, or after `ms`, with `work` carrying on. */
async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** One dispatch pass, as the callers waiting for it see it. */
interface Pass {
  done: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

function newPass(): Pass {
  let resolve!: Pass['resolve'];
  let reject!: Pass['reject'];
  const done = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { done, resolve, reject };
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

/**
 * A client's capabilities as a session request stores them. `xenon:libraryApp` is the Hub's own
 * record, since it decides which devices may be granted: whatever a client sent under that name
 * is dropped, and only the Hub's option sets it.
 */
function storedCapabilities(
  requested: Record<string, unknown>,
  libraryApp: LibraryAppBinding | undefined,
): Record<string, unknown> {
  const caps = withoutOptionSecrets(requested);
  delete caps[LIBRARY_APP_CAPABILITY];
  if (!libraryApp) return caps;
  const { id, packageId, devices } = libraryApp;
  // Refused here rather than queued to time out: no device could ever serve it.
  if (devices?.length === 0) {
    throw new SelectorError('no device can run the library app this session names');
  }
  caps[LIBRARY_APP_CAPABILITY] = { id, packageId, ...(devices !== undefined && { devices }) };
  // One that does not read back would be stored and then restrict nothing.
  if (!libraryAppOf(caps)) throw new Error('malformed library app binding');
  return caps;
}

/** The library app of a stored request; one that cannot be read never means "any device". */
function storedLibraryApp(caps: Record<string, unknown>): LibraryAppBinding | null {
  const app = libraryAppOf(caps);
  if (!app && caps[LIBRARY_APP_CAPABILITY] !== undefined) {
    throw new SelectorError('the stored library app of this session cannot be read');
  }
  return app;
}

/** A session on an SDK lease can take only its member's device, so waiting would not help. */
function requireAppRunsOn(app: LibraryAppBinding | null, deviceId: string): void {
  if (app?.devices !== undefined && !app.devices.includes(deviceId)) {
    throw new SdkLeaseError(
      409,
      'device_not_provisioned',
      "the leased device cannot run the library app: it is not in the app's provisioning profile",
    );
  }
}

/** Secrets a client may send in Xenon's options, as the plugin's clients do (ADR-0027, 0030). */
const OPTION_SECRETS = ['accessKey', 'token', 'sessionToken', 'leaseToken'];

/**
 * The capabilities without the secrets of `xe:options` / `xenon:options`: an SDK lease's
 * `appiumCapabilities` carry its token, and nothing that is stored, logged or sent to a Node may.
 * `/wd/hub` drops them in pluginCompat already; this covers every other way in.
 */
export function withoutOptionSecrets(caps: Record<string, unknown>): Record<string, unknown> {
  const out = { ...caps };
  for (const key of ['xe:options', 'xenon:options']) {
    const value = out[key];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const kept = { ...(value as Record<string, unknown>) };
    for (const secret of OPTION_SECRETS) delete kept[secret];
    out[key] = kept;
  }
  return out;
}

/**
 * The SDK lease a session names (`xenon:lease`, and `xenon:leaseMember` for a lease of several
 * devices), or null. The plugin's `xe:options.leaseId` arrives here translated (pluginCompat).
 */
export function leaseOf(caps: Record<string, unknown>): { id: string; member?: number } | null {
  const id = caps['xenon:lease'];
  if (id === undefined || id === null) return null;
  if (typeof id !== 'string' || id === '' || id.length > 128) {
    throw new SelectorError('xenon:lease must be the id of an SDK lease');
  }
  const raw = caps['xenon:leaseMember'];
  if (raw === undefined || raw === null) return { id };
  const member = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof member !== 'number' || !Number.isInteger(member) || member < 0 || member > 63) {
    throw new SelectorError('xenon:leaseMember must be a member index: 0, 1, ...');
  }
  return { id, member };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The build a request names, read as SessionHistory reads it for a granted one. */
function requestedBuild(caps: Record<string, unknown>): string | null {
  return asString(caps['xenon:build']) ?? null;
}

/**
 * The platform a request asked for: `platformName`, which device selection matches, else the
 * prefixed form a W3C client may send.
 */
function requestedPlatform(caps: Record<string, unknown>): string | null {
  return asString(caps.platformName) ?? asString(caps['appium:platformName']) ?? null;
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
      deviceType: held.device.deviceType ?? 'real',
    },
  };
}
