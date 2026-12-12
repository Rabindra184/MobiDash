import { randomUUID } from 'crypto';
import { createLogger, DeviceState } from '@xenon-device-management/core';
import type { Principal } from '../auth/principal';
import { TeamVisibility } from '../teams/TeamVisibility';
import { randomToken, safeEqual, sha256Hex } from '../auth/secrets';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf, SYSTEM_ACTOR } from '../audit/context';
import type { ClaimedRequest, SessionQueue } from '../session/SessionQueue';
import type { AcquireResult, GroupMember, LeaseService, LeasedDevice } from './LeaseService';
import { LeaseNotHeldError, SDK_LEASE_OWNER } from './LeaseService';
import { PoolAccessError, SelectorError, TeamRequiredError } from '../device/selection';
import { DeviceSetService } from '../device/DeviceSetService';

const log = createLogger('SdkLeaseService');

/**
 * SDK leases (docs/adr/0030): the plugin's `/sdk/leases`, one to eight devices held for a
 * pipeline or an AI agent, granted all or none. The devices are RESERVATION leases owned by the
 * SDK lease (LeaseService), so nothing here decides who owns a device; this service keeps the
 * lease's own row (`sdk_leases`): its token, its heartbeats, its end, and its place in line.
 *
 * A lease ends when it is released, when it misses three heartbeats (an agent's lease, taken
 * through `/xenon/mcp`, has none to miss), at `endsAt`, or, for a lease of several devices, when
 * one of them is lost. The device reservations carry the nearer of the heartbeat deadline and the
 * end as their expiry, so the lease sweep frees the devices on the database clock even when no
 * request ever reads the lease again.
 */

export const MAX_MEMBERS = 8;
export const MIN_DURATION_MS = 60_000;
export const MAX_DURATION_MS = 24 * 3_600_000;
/** A plain client's lease lasts 30 minutes, an agent's 15, when it asks for no duration. */
export const DEFAULT_DURATION_MS = 30 * 60_000;
export const AGENT_DURATION_MS = 15 * 60_000;
export const MIN_HEARTBEAT_S = 10;
export const MAX_HEARTBEAT_S = 300;
export const DEFAULT_HEARTBEAT_S = 30;
export const MAX_WAIT_MS = 3_600_000;
/** Longest a GET holds the request open (a proxy may cut a longer one). */
export const GET_WAIT_MAX_MS = 25_000;
/** A lease of several devices ends once one has been unplugged this long. */
export const LOST_AFTER_MS = 60_000;
/** Heartbeats a lease may miss before it ends. */
const MISSED_HEARTBEATS = 3;
const MAX_TEXT = 256;
const NOW = `(now() AT TIME ZONE 'utc')`;

/** A refusal with the plugin's status and `error` code, which clients act on. */
export class SdkLeaseError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SdkLeaseError';
  }
}

/** One member's filters, as the plugin's clients send them. */
export interface LeaseFilters {
  platform: 'android' | 'ios';
  udid?: string;
  host?: string;
  deviceType?: string;
  tags?: string[];
  excludeTags?: string[];
  platformVersion?: string;
  minSDK?: string;
  maxSDK?: string;
  deviceName?: string;
  /**
   * Set by the Hub, never read from a request: the team of a key limited to one (ADR-0038), so
   * only that team counts when the lease is served, also after a restart.
   */
  team?: string;
}

export interface CreateLeaseInput {
  filters?: unknown;
  members?: unknown;
  durationMs?: unknown;
  heartbeatSeconds?: unknown;
  waitMs?: unknown;
  reason?: unknown;
  buildId?: unknown;
  /**
   * The team the lease is charged to, by id or name (ADR-0046); only it counts on team pools.
   * Needed when several of the caller's teams could be charged and one has a device limit.
   */
  team?: unknown;
}

/** How the lease was taken: an agent's (`/xenon/mcp`) needs no heartbeats. Never from a body. */
export interface CreateLeaseContext {
  agent?: boolean;
  /**
   * The agent's OAuth grant (ADR-0045), for an agent's lease only: revoking the grant ends the
   * lease (`grant_revoked`).
   */
  grantId?: string;
}

type LeasePrincipal = Pick<Principal, 'orgId' | 'actor'> &
  Partial<Pick<Principal, 'keyId' | 'teamId'>>;

interface Row {
  id: string;
  organizationId: string;
  tokenHash: string;
  createdByType: string;
  createdById: string;
  members: { filters: LeaseFilters; deviceId?: string }[];
  heartbeatSeconds: number;
  heartbeatFree: boolean;
  durationMs: number;
  reason: string | null;
  buildId: string | null;
  state: 'WAITING' | 'GRANTED' | 'ENDED';
  endReason: string | null;
  createdAt: Date;
  heartbeatAt: Date;
  waitUntil: Date | null;
  grantedAt: Date | null;
  endsAt: Date | null;
  endedAt: Date | null;
  /** The database clock when the row was read. */
  now: Date;
}

const ROW = `id, organization_id AS "organizationId", token_hash AS "tokenHash",
  created_by_type AS "createdByType", created_by_id AS "createdById", members,
  heartbeat_seconds AS "heartbeatSeconds", heartbeat_free AS "heartbeatFree",
  duration_ms AS "durationMs", reason, build_id AS "buildId", state, end_reason AS "endReason",
  created_at AS "createdAt", heartbeat_at AS "heartbeatAt", wait_until AS "waitUntil",
  granted_at AS "grantedAt", ends_at AS "endsAt", ended_at AS "endedAt", ${NOW} AS now`;

/** A leased device, as the answer describes it (the plugin's shape). */
export interface LeaseDevice {
  udid: string;
  host: string;
  platform?: string;
  sdk?: string;
  name?: string;
  screen: { width?: string; height?: string };
  realDevice?: boolean;
}

export interface GrantedMember {
  index: number;
  device: LeaseDevice;
  /** The plugin reserved driver ports here; a Node picks its own, so this is always empty. */
  allocatedPorts: Record<string, number>;
  appiumCapabilities: Record<string, unknown>;
}

export interface GrantedBody {
  leaseId: string;
  leaseToken: string;
  status: 'granted';
  device: LeaseDevice;
  expiresAt: number;
  heartbeatSeconds: number;
  allocatedPorts: Record<string, number>;
  appiumCapabilities: Record<string, unknown>;
  members: GrantedMember[];
}

export interface WaitingBody {
  leaseId: string;
  leaseToken: string;
  status: 'waiting';
  /** 1 for the head of the line. */
  position: number;
  waitUntil: number;
  heartbeatSeconds: number;
}

export type LeaseAnswer =
  | { status: 'granted'; body: GrantedBody }
  | { status: 'waiting'; body: WaitingBody };

/** A lease as its organisation's members may list it: never its token. */
export interface LeaseSummary {
  leaseId: string;
  state: 'waiting' | 'granted';
  createdBy: { type: string; id: string };
  heartbeatFree: boolean;
  expiresAt: number | null;
  waitUntil: number | null;
  reason: string | null;
  devices: { udid: string; host: string; name: string | null; platform: string | null }[];
}

/** A session asking for a lease's member: the device it must take, or why it cannot. */
export interface LeaseBinding {
  leaseId: string;
  deviceId: string;
}

export interface SdkLeaseServiceOptions {
  db: any;
  leases: LeaseService;
  queue: SessionQueue;
  audit?: AuditSink;
  /** Serve the queue once (LeasedSessionService.dispatch); set after construction. */
  dispatch?: () => Promise<void>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function text(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_TEXT) {
    throw bad(`${name} must be a non-empty string of at most ${MAX_TEXT} characters`);
  }
  return value.trim();
}

function list(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    !value.every((v) => typeof v === 'string' && v !== '' && v.length <= MAX_TEXT)
  ) {
    throw bad(`${name} must be an array of at most 64 non-empty strings`);
  }
  return value.length ? [...new Set(value as string[])] : undefined;
}

const VERSION = /^\d{1,6}(\.\d{1,6}){0,5}$/;

function version(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const v = typeof value === 'number' ? String(value) : value;
  if (typeof v !== 'string' || !VERSION.test(v.trim())) {
    throw bad(`${name} must be a version of dotted numbers, like 14 or 17.4`);
  }
  return v.trim();
}

const bad = (details: string) => new SdkLeaseError(400, 'bad_request', details);

/** One member's filters, checked. `teamId` and anything unknown are ignored, as the plugin does. */
export function parseFilters(raw: unknown, at: string): LeaseFilters {
  if (!isObject(raw)) throw bad(`${at}.platform required`);
  const platform = typeof raw.platform === 'string' ? raw.platform : undefined;
  if (platform !== 'android' && platform !== 'ios') {
    throw bad(`${at}.platform required: android or ios, in lowercase`);
  }
  const deviceType = text(raw.deviceType, `${at}.deviceType`);
  if (deviceType && !['real', 'emulator', 'simulator'].includes(deviceType)) {
    throw bad(`${at}.deviceType must be real, emulator or simulator`);
  }
  const filters: LeaseFilters = { platform };
  const set = <K extends keyof LeaseFilters>(k: K, v: LeaseFilters[K] | undefined) => {
    if (v !== undefined) filters[k] = v;
  };
  set('udid', text(raw.udid, `${at}.udid`));
  set('host', text(raw.host, `${at}.host`));
  set('deviceType', deviceType);
  set('tags', list(raw.tags, `${at}.tags`));
  set('excludeTags', list(raw.excludeTags, `${at}.excludeTags`));
  // `platformVersion` wins over its `sdk` alias, as in the plugin.
  set(
    'platformVersion',
    version(raw.platformVersion, `${at}.platformVersion`) ?? version(raw.sdk, `${at}.sdk`),
  );
  set('minSDK', version(raw.minSDK, `${at}.minSDK`));
  set('maxSDK', version(raw.maxSDK, `${at}.maxSDK`));
  set('deviceName', text(raw.deviceName, `${at}.deviceName`));
  return filters;
}

/**
 * A member's filters as the lease query reads them. `platformVersion` is "this version": its
 * own components at both bounds, so `14` admits 14 and 14.1 but not 15 or 140.
 */
export function criteriaOf(
  filters: LeaseFilters,
  creator: { type: string; id: string },
): GroupMember {
  return {
    // Unused for an SDK lease's reservation (LeaseService); the group's owner is the lease.
    owner: { type: SDK_LEASE_OWNER, id: '' },
    platform: filters.platform,
    ...(filters.udid && { udid: filters.udid }),
    ...(filters.host && { host: filters.host }),
    ...(filters.deviceType && { deviceType: filters.deviceType }),
    ...(filters.tags && { tags: filters.tags }),
    ...(filters.excludeTags && { excludeTags: filters.excludeTags }),
    ...(filters.deviceName && { deviceName: filters.deviceName }),
    ...(filters.team && { team: filters.team }),
    ...((filters.platformVersion || filters.minSDK) && {
      minVersion: higher(filters.platformVersion, filters.minSDK),
    }),
    ...((filters.platformVersion || filters.maxSDK) && {
      maxVersion: lower(filters.platformVersion, filters.maxSDK),
    }),
    creator,
  };
}

const parts = (v: string) => v.split('.').map(Number);
function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
function higher(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b;
  return compare(a, b) >= 0 ? a : b;
}
function lower(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b;
  return compare(a, b) <= 0 ? a : b;
}

function integer(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw bad(`${name} must be a number`);
  return value;
}

const clamp = (v: number, min: number, max: number) => Math.round(Math.max(min, Math.min(v, max)));

export class SdkLeaseService {
  private readonly db: any;
  private readonly leases: LeaseService;
  private readonly queue: SessionQueue;
  private readonly audit?: AuditSink;
  private dispatchQueue: () => Promise<void>;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: SdkLeaseServiceOptions) {
    this.db = options.db;
    this.leases = options.leases;
    this.queue = options.queue;
    this.audit = options.audit;
    this.dispatchQueue = options.dispatch ?? (async () => undefined);
  }

  /** The queue's dispatcher, which serves waiting leases in line with sessions. */
  setDispatch(dispatch: () => Promise<void>): void {
    this.dispatchQueue = dispatch;
  }

  /** Whether an agent's OAuth grant still stands (ADR-0045); the sweep ends leases of one that does not. */
  private grantLive: ((grantId: string) => Promise<boolean>) | null = null;

  setGrantCheck(check: ((grantId: string) => Promise<boolean>) | null): void {
    this.grantLive = check;
  }

  /**
   * Take a lease: granted now, waiting in line (`waitMs` > 0), or refused with the plugin's
   * codes: 404 `no_matching_device`, 409 `all_matching_busy` (with `retryAfterMs`).
   */
  async create(
    principal: LeasePrincipal,
    input: CreateLeaseInput,
    context: CreateLeaseContext = {},
  ): Promise<LeaseAnswer> {
    const keyTeam = await this.teamOf(principal, input.team);
    const members = this.readMembers(input).map((f) => (keyTeam ? { ...f, team: keyTeam } : f));
    const waitMs = integer(input.waitMs, 'waitMs', 0);
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
      throw bad(`waitMs must be an integer from 0 to ${MAX_WAIT_MS}`);
    }
    const agent = context.agent === true;
    const durationMs = clamp(
      integer(input.durationMs, 'durationMs', agent ? AGENT_DURATION_MS : DEFAULT_DURATION_MS),
      MIN_DURATION_MS,
      MAX_DURATION_MS,
    );
    const heartbeatSeconds = clamp(
      integer(input.heartbeatSeconds, 'heartbeatSeconds', DEFAULT_HEARTBEAT_S),
      MIN_HEARTBEAT_S,
      MAX_HEARTBEAT_S,
    );
    const reason = text(input.reason, 'reason') ?? null;
    const buildId = text(input.buildId, 'buildId') ?? null;
    const id = randomUUID();
    const token = randomToken(32);

    return audited(
      this.audit,
      {
        orgId: principal.orgId,
        action: 'sdk_lease.create',
        actor: actorOf(principal),
        target: { type: 'sdk_lease', id },
        detail: { members: members.length, waitMs, agent, note: reason },
      },
      () =>
        this.take(principal, {
          id,
          token,
          members,
          waitMs,
          durationMs,
          heartbeatSeconds,
          agent,
          grantId: agent ? (context.grantId ?? null) : null,
          reason,
          buildId,
        }),
      (answer) => ({
        detail: {
          members: members.length,
          waitMs,
          agent,
          note: reason,
          status: answer.status,
          udids:
            answer.status === 'granted'
              ? answer.body.members.map((m) => m.device.udid).join(',')
              : null,
        },
      }),
    );
  }

  /**
   * The team the lease counts and is charged to: the one it names, checked as `xenon:team` is
   * (the caller must be in it; a key limited to a team may name only that one), else the key's.
   */
  private async teamOf(principal: LeasePrincipal, named: unknown): Promise<string | undefined> {
    if (named === undefined || named === null) return principal.teamId ?? undefined;
    if (typeof named !== 'string' || named === '' || named.length > MAX_TEXT) {
      throw bad('team must be a team id or name');
    }
    try {
      const checked = await new DeviceSetService(this.db).check(
        principal.orgId,
        principal.actor,
        { team: named },
        principal.teamId ?? null,
      );
      return checked.teamId;
    } catch (err) {
      if (err instanceof PoolAccessError) throw new SdkLeaseError(403, 'forbidden', err.message);
      if (err instanceof SelectorError) throw bad(err.message);
      throw err;
    }
  }

  private readMembers(input: CreateLeaseInput): LeaseFilters[] {
    if (input.members !== undefined) {
      if (input.filters !== undefined) throw bad('send filters or members, not both');
      if (
        !Array.isArray(input.members) ||
        input.members.length < 1 ||
        input.members.length > MAX_MEMBERS
      ) {
        throw bad(`members must list 1 to ${MAX_MEMBERS} members`);
      }
      return input.members.map((m, i) =>
        parseFilters(isObject(m) ? m.filters : undefined, `members[${i}].filters`),
      );
    }
    return [parseFilters(input.filters, 'filters')];
  }

  private async take(
    principal: LeasePrincipal,
    l: {
      id: string;
      token: string;
      members: LeaseFilters[];
      waitMs: number;
      durationMs: number;
      heartbeatSeconds: number;
      agent: boolean;
      grantId: string | null;
      reason: string | null;
      buildId: string | null;
    },
  ): Promise<LeaseAnswer> {
    const orgId = principal.orgId;
    await this.db.$queryRawUnsafe(
      `INSERT INTO sdk_leases (id, organization_id, token_hash, created_by_type, created_by_id,
                               members, heartbeat_seconds, heartbeat_free, duration_ms, reason,
                               build_id, state, wait_until, grant_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, 'WAITING',
               ${NOW} + ($12::double precision * interval '1 millisecond'), $13)`,
      l.id,
      orgId,
      sha256Hex(l.token),
      principal.actor.type,
      principal.actor.id,
      JSON.stringify(l.members.map((filters) => ({ filters }))),
      l.heartbeatSeconds,
      l.agent,
      l.durationMs,
      l.reason,
      l.buildId,
      l.waitMs,
      l.grantId,
    );
    let row = (await this.load(orgId, l.id))!;
    // Asked now, it comes after everyone already waiting: it takes no device one of them holds.
    let result;
    try {
      result = await this.reserve(
        row,
        await this.queue.heldInOrg(orgId),
        await this.queue.heldTeamsInOrg(orgId),
      );
    } catch (err) {
      if (!(err instanceof TeamRequiredError)) throw err;
      await this.end(row, 'team_required');
      throw new SdkLeaseError(400, 'team_required', err.message);
    }
    if (result.granted) {
      row = (await this.markGranted(row, result.granted)) ?? row;
      if (row.state === 'GRANTED') {
        return { status: 'granted', body: await this.grantedNow(row, l.token) };
      }
    } else if (result.quota && (!result.feasible || l.waitMs === 0)) {
      // Its team already holds what its device limit allows (ADR-0046); with no wait asked for,
      // or more devices than the limit, it is refused rather than queued.
      await this.end(row, 'quota_exceeded');
      throw new SdkLeaseError(
        409,
        'quota_exceeded',
        result.feasible
          ? 'Your team already holds as many devices as its limit allows'
          : "The lease needs more of your team's devices than its device limit",
        result.feasible ? { retryAfterMs: 2_000 } : {},
      );
    } else if (!result.feasible) {
      await this.end(row, 'no_matching_device');
      throw new SdkLeaseError(
        404,
        'no_matching_device',
        l.members.length > 1
          ? 'No device you can use matches one of the members, or there are not enough for every member to have its own'
          : 'No device you can use matches the filters',
      );
    } else if (l.waitMs === 0) {
      await this.end(row, 'all_matching_busy');
      throw new SdkLeaseError(409, 'all_matching_busy', 'Every matching device is in use', {
        retryAfterMs: 2_000,
      });
    } else {
      await this.queue.enqueueGroup({
        groupId: l.id,
        kind: 'sdk_lease',
        organizationId: orgId,
        createdBy: principal.actor,
        // The lead's id is the lease's, so the line is found from the lease.
        // The lease's team goes in so the queue puts it in that team's fair line (ADR-0056).
        members: l.members.map((m, i) => ({
          id: i === 0 ? l.id : `${l.id}:${i}`,
          role: `member-${i}`,
          capabilities: m.team ? { 'xenon:team': m.team } : {},
        })),
        leaseTtlMs: l.durationMs,
        queueTimeoutMs: l.waitMs,
      });
      await this.dispatchQueue().catch((err) => log.error(`Dispatch after lease failed: ${err}`));
    }
    return this.answer((await this.load(orgId, l.id))!, l.token);
  }

  /** The lease's devices, all or none. Ends any half-grant a crashed process left first. */
  private async reserve(
    row: Row,
    excludeDeviceIds: string[],
    heldTeams: Record<string, number> = {},
  ) {
    for (const held of await this.leases.listGroup(row.organizationId, row.id)) {
      await this.leases
        .release(held.lease.id, held.lease.fencingToken, 'abandoned', { cleanup: false })
        .catch(() => undefined);
    }
    const creator = { type: row.createdByType, id: row.createdById };
    return this.leases.acquireGroup({
      organizationId: row.organizationId,
      ttlMs: this.reservationTtlMs(row, row.durationMs),
      // The lease ends `durationMs` after its grant: no device it would hold into someone's
      // booked slot is taken (XEN-132).
      holdMs: row.durationMs,
      members: row.members.map((m) => criteriaOf(m.filters, creator)),
      excludeDeviceIds,
      heldTeams,
      sdkLease: row.id,
    });
  }

  /** How long the devices stay reserved from now: to the end, or to the heartbeat deadline. */
  private reservationTtlMs(row: Pick<Row, 'heartbeatFree' | 'heartbeatSeconds'>, leftMs: number) {
    if (row.heartbeatFree) return Math.max(1, leftMs);
    return Math.max(1, Math.min(leftMs, row.heartbeatSeconds * 1000 * MISSED_HEARTBEATS));
  }

  /** A grant only lands on a lease still waiting; one that ended meanwhile gives it back. */
  private async markGranted(row: Row, granted: AcquireResult[]): Promise<Row | null> {
    const byGroup = new Map(granted.map((g, i) => [i, g.device.id]));
    const members = row.members.map((m, i) => ({ ...m, deviceId: byGroup.get(i) }));
    const [updated] = await this.db.$queryRawUnsafe(
      `UPDATE sdk_leases
          SET state = 'GRANTED', granted_at = ${NOW}, heartbeat_at = ${NOW}, members = $2::jsonb,
              ends_at = ${NOW} + ($3::double precision * interval '1 millisecond')
        WHERE id = $1 AND state = 'WAITING'
        RETURNING ${ROW}`,
      row.id,
      JSON.stringify(members),
      row.durationMs,
    );
    if (!updated) {
      await this.leases
        .release(granted[0].lease.id, granted[0].lease.fencingToken, 'sdk_lease_ended', {
          cleanup: false,
        })
        .catch(() => undefined);
      return null;
    }
    log.info(
      `SDK lease ${row.id} granted ${granted.map((g) => g.device.udid).join(', ')} to ${row.createdByType}:${row.createdById}`,
    );
    return updated;
  }

  /**
   * Serve a waiting lease claimed from the queue: reserve its devices, or hold what was free for
   * it and wait on. Called by the queue's dispatcher, in line with sessions.
   */
  async serveQueued(request: ClaimedRequest): Promise<void> {
    const row = request.groupId ? await this.load(request.organizationId, request.groupId) : null;
    if (!row || row.state !== 'WAITING') {
      await this.queue.finish(request.id, ['DISPATCHING'], 'CANCELLED', 'sdk lease ended');
      return;
    }
    let result;
    try {
      result = await this.reserve(
        row,
        await this.queue.heldAhead(request.id),
        await this.queue.heldTeamsAhead(request.id),
      );
    } catch (err) {
      // A team limit set since it was queued makes its team ambiguous (ADR-0046).
      if (!(err instanceof TeamRequiredError)) throw err;
      await this.end(row, 'team_required');
      return;
    }
    if (!result.granted) {
      // A lease whose devices are all gone keeps waiting (the plugin's rule), holding nothing;
      // so does one over its team's device limit (ADR-0046), whose `partial` is empty.
      await this.queue.hold(
        row.id,
        result.feasible ? result.partial : result.partial.map(() => null),
        result.teams,
      );
      await this.queue.unclaim(request.id);
      return;
    }
    await this.markGranted(row, result.granted);
    // Its place in line is used up; it is no session, so it never becomes ALLOCATED.
    await this.queue.finish(request.id, ['DISPATCHING'], 'ENDED', 'sdk lease granted');
  }

  private async load(orgId: string, id: string): Promise<Row | null> {
    const rows = await this.db.$queryRawUnsafe(
      `SELECT ${ROW} FROM sdk_leases WHERE id = $1 AND organization_id = $2`,
      id,
      orgId,
    );
    return rows[0] ?? null;
  }

  /**
   * The lease, if `token` is its token. Unknown, another organisation's and a wrong token all
   * answer the same 403, so lease ids cannot be probed.
   */
  private async held(orgId: string, id: string, token: string | undefined): Promise<Row> {
    if (!token) throw new SdkLeaseError(403, 'missing_lease_token', 'x-xenon-lease-token required');
    const row = typeof id === 'string' && id.length <= 128 ? await this.load(orgId, id) : null;
    if (!row || !safeEqual(sha256Hex(token), row.tokenHash)) {
      throw new SdkLeaseError(403, 'token_mismatch', 'lease token does not match');
    }
    return row;
  }

  /**
   * Bring a lease up to date: a wait that ran out or missed its heartbeats ends, and a granted
   * lease whose devices are gone has ended (the reservations' expiry is the heartbeat rule).
   */
  private async settle(row: Row): Promise<Row> {
    if (row.state === 'WAITING') {
      if (row.waitUntil && row.waitUntil <= row.now) return this.end(row, 'wait_timed_out');
      if (this.missedHeartbeats(row)) return this.end(row, 'missed_heartbeats');
      return row;
    }
    if (row.state === 'GRANTED') {
      const live = await this.leases.listGroup(row.organizationId, row.id);
      if (live.length === row.members.length && live.length > 0) return row;
      return this.end(row, await this.whyGone(row));
    }
    return row;
  }

  private missedHeartbeats(
    row: Pick<Row, 'heartbeatFree' | 'heartbeatSeconds' | 'heartbeatAt' | 'now'>,
  ) {
    if (row.heartbeatFree) return false;
    const deadline = row.heartbeatAt.getTime() + row.heartbeatSeconds * 1000 * MISSED_HEARTBEATS;
    return deadline <= row.now.getTime();
  }

  /** Why a granted lease's reservations ended, in the plugin's words where it has them. */
  private async whyGone(row: Row): Promise<string> {
    const [last] = await this.db.$queryRawUnsafe(
      `SELECT release_reason AS reason FROM device_leases
        WHERE group_id = $1 AND organization_id = $2 AND state <> 'ACTIVE'
        ORDER BY released_at DESC NULLS LAST LIMIT 1`,
      row.id,
      row.organizationId,
    );
    const reason: string | null = last?.reason ?? null;
    if (reason === 'expired' || reason === null) {
      return row.endsAt && row.endsAt.getTime() <= row.now.getTime() + 1_000
        ? 'expired'
        : this.missedHeartbeats(row)
          ? 'missed_heartbeats'
          : 'expired';
    }
    return reason;
  }

  /** End the lease (once), give back its devices or its place in line. */
  private async end(row: Row, reason: string, auditAs: 'end' | 'release' = 'end'): Promise<Row> {
    const [ended] = await this.db.$queryRawUnsafe(
      `UPDATE sdk_leases SET state = 'ENDED', end_reason = $2, ended_at = ${NOW}
        WHERE id = $1 AND state <> 'ENDED'
        RETURNING ${ROW}`,
      row.id,
      reason,
    );
    if (!ended) return (await this.load(row.organizationId, row.id)) ?? row;
    if (row.state === 'WAITING') {
      await this.queue.finish(row.id, ['QUEUED', 'DISPATCHING'], 'CANCELLED', reason);
    }
    const live = await this.leases.listGroup(row.organizationId, row.id);
    if (live[0]) {
      await this.leases
        .release(live[0].lease.id, live[0].lease.fencingToken, reason)
        .catch((err) => {
          if (!(err instanceof LeaseNotHeldError)) throw err;
        });
    }
    if (auditAs === 'end' && row.state !== 'WAITING' && reason !== 'all_matching_busy') {
      await this.audit?.record({
        orgId: row.organizationId,
        action: 'sdk_lease.end',
        actor: SYSTEM_ACTOR,
        target: { type: 'sdk_lease', id: row.id },
        detail: { reason: reason.slice(0, 100) },
      });
    }
    if (live.length) await this.dispatchQueue().catch(() => undefined);
    return ended;
  }

  private gone(row: Row): SdkLeaseError {
    const message = `lease ${row.id} is ended`;
    const reason = row.endReason;
    return new SdkLeaseError(410, 'gone', message, reason ? { reason } : {});
  }

  /**
   * `GET /:id`: the lease as it is now, counting as a heartbeat. With `waitMs` (at most 25 s) a
   * waiting lease is answered as soon as it is granted or its position changes, or after that
   * long. 410 once it has ended.
   */
  async get(
    orgId: string,
    id: string,
    token: string | undefined,
    waitMs = 0,
    signal?: AbortSignal,
  ): Promise<LeaseAnswer> {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > GET_WAIT_MAX_MS) {
      throw bad(`waitMs must be an integer from 0 to ${GET_WAIT_MAX_MS}`);
    }
    let row = await this.held(orgId, id, token);
    row = await this.beat(row);
    const first = await this.answer(row, token!);
    const until = Date.now() + waitMs;
    if (first.status !== 'waiting' || waitMs === 0) return first;
    for (;;) {
      if (signal?.aborted || Date.now() >= until) return this.answer(row, token!);
      await new Promise((r) => setTimeout(r, Math.min(500, until - Date.now())));
      row = (await this.load(orgId, id))!;
      const now = await this.answer(row, token!);
      if (now.status !== 'waiting' || now.body.position !== first.body.position) return now;
    }
  }

  /** The current answer for a lease, or 410. */
  private async answer(row: Row, token: string): Promise<LeaseAnswer> {
    row = await this.settle(row);
    if (row.state === 'ENDED') throw this.gone(row);
    if (row.state === 'GRANTED')
      return { status: 'granted', body: await this.grantedNow(row, token) };
    const position = await this.queue.positionOf(row.id);
    return {
      status: 'waiting',
      body: {
        leaseId: row.id,
        leaseToken: token,
        status: 'waiting',
        position: (position ?? 0) + 1,
        waitUntil: row.waitUntil?.getTime() ?? 0,
        heartbeatSeconds: row.heartbeatSeconds,
      },
    };
  }

  /** Record a heartbeat and carry the reservations to the next deadline. */
  private async beat(row: Row): Promise<Row> {
    row = await this.settle(row);
    if (row.state === 'ENDED') throw this.gone(row);
    const [beaten] = await this.db.$queryRawUnsafe(
      `UPDATE sdk_leases SET heartbeat_at = ${NOW} WHERE id = $1 AND state <> 'ENDED'
        RETURNING ${ROW}`,
      row.id,
    );
    if (!beaten) throw this.gone(row);
    if (beaten.state === 'GRANTED') await this.renewTo(beaten);
    return beaten;
  }

  /** Renew the reservations to the nearer of the end and the heartbeat deadline. */
  private async renewTo(row: Row): Promise<void> {
    const left = (row.endsAt?.getTime() ?? row.now.getTime()) - row.now.getTime();
    const [live] = await this.leases.listGroup(row.organizationId, row.id);
    if (!live || left <= 0) return;
    await this.leases
      .renew(live.lease.id, live.lease.fencingToken, this.reservationTtlMs(row, left))
      .catch((err) => {
        if (!(err instanceof LeaseNotHeldError)) throw err;
      });
  }

  /** `POST /:id/heartbeat`: `{ heartbeatedAt, expiresAt }`, plus `status` and `position` while waiting. */
  async heartbeat(
    orgId: string,
    id: string,
    token: string | undefined,
  ): Promise<Record<string, unknown>> {
    const row = await this.beat(await this.held(orgId, id, token));
    const answer = await this.answer(row, token!);
    return {
      heartbeatedAt: row.heartbeatAt.getTime(),
      expiresAt: answer.status === 'granted' ? answer.body.expiresAt : null,
      ...(answer.status === 'waiting' && {
        status: 'waiting',
        position: answer.body.position,
      }),
    };
  }

  /**
   * `POST /:id/extend`: the lease lasts at least `durationMs` from now, never less than it
   * already does, at most 24 hours after it was granted. Counts as a heartbeat.
   */
  async extend(
    orgId: string,
    id: string,
    token: string | undefined,
    durationMs: unknown,
  ): Promise<{ expiresAt: number }> {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
      throw bad('durationMs required');
    }
    const row = await this.settle(await this.held(orgId, id, token));
    if (row.state === 'ENDED') throw this.gone(row);
    if (row.state === 'WAITING') {
      throw new SdkLeaseError(409, 'lease_waiting', 'The lease is still waiting for its devices');
    }
    return audited(
      this.audit,
      { orgId, action: 'sdk_lease.extend', target: { type: 'sdk_lease', id } },
      async () => {
        await this.refuseBooked(row, Math.max(0, durationMs));
        const [updated] = await this.db.$queryRawUnsafe(
          `UPDATE sdk_leases
              SET heartbeat_at = ${NOW},
                  ends_at = LEAST(GREATEST(ends_at,
                                           ${NOW} + ($2::double precision * interval '1 millisecond')),
                                  granted_at + ($3::double precision * interval '1 millisecond'))
            WHERE id = $1 AND state = 'GRANTED'
            RETURNING ${ROW}`,
          id,
          Math.max(0, durationMs),
          MAX_DURATION_MS,
        );
        if (!updated) throw this.gone(row);
        await this.renewTo(updated);
        return { expiresAt: updated.endsAt.getTime() };
      },
      (r) => ({ detail: { until: new Date(r.expiresAt).toISOString() } }),
    );
  }

  /**
   * Refuse an extension that would carry a member's device into a booked slot (XEN-132), the
   * creator's own included: the sweep can extend a reservation at the slot, never an SDK lease,
   * so BookingService refuses the reverse order too. The end is worked out as the extend UPDATE
   * does: at least what is left, at most 24 hours after the grant. An extension that moves
   * nothing is never refused.
   */
  private async refuseBooked(row: Row, durationMs: number): Promise<void> {
    const now = row.now.getTime();
    const current = row.endsAt?.getTime() ?? now;
    const cap = (row.grantedAt?.getTime() ?? now) + MAX_DURATION_MS;
    const end = Math.min(Math.max(current, now + durationMs), cap);
    if (end <= current) return;
    for (const m of row.members) {
      if (!m.deviceId) continue;
      const startsAt = await this.leases.bookingBlocks(
        row.organizationId,
        m.deviceId,
        end - now,
        null,
      );
      if (startsAt) {
        throw new SdkLeaseError(
          409,
          'booked',
          `A device of the lease is booked from ${startsAt.toISOString()}`,
          { startsAt: startsAt.getTime() },
        );
      }
    }
  }

  /** `DELETE /:id`: give the devices back, or give up the wait. 404 when it had already ended. */
  async release(orgId: string, id: string, token: string | undefined): Promise<void> {
    const row = await this.settle(await this.held(orgId, id, token));
    if (row.state === 'ENDED') throw new SdkLeaseError(404, 'not_found', 'lease already ended');
    await audited(
      this.audit,
      { orgId, action: 'sdk_lease.release', target: { type: 'sdk_lease', id } },
      async () => {
        await this.end(row, 'released', 'release');
      },
    );
  }

  /**
   * The organisation's live leases, newest first, for a member to see who holds what. With a
   * `viewer`, someone else's lease on a device hidden from them is left out (ADR-0038).
   */
  async list(orgId: string, viewer?: Principal): Promise<LeaseSummary[]> {
    const hidden = viewer
      ? await new TeamVisibility(this.db).hiddenUdids(viewer)
      : new Set<string>();
    const rows: Row[] = await this.db.$queryRawUnsafe(
      `SELECT ${ROW} FROM sdk_leases
        WHERE organization_id = $1 AND state <> 'ENDED'
        ORDER BY created_at DESC LIMIT 500`,
      orgId,
    );
    const out: LeaseSummary[] = [];
    for (const r of rows) {
      const row = await this.settle(r);
      if (row.state === 'ENDED') continue;
      const devices = row.state === 'GRANTED' ? await this.devicesOf(row) : ([] as LeasedDevice[]);
      const theirs =
        viewer && row.createdByType === viewer.actor.type && row.createdById === viewer.actor.id;
      if (!theirs && devices.some((d) => hidden.has(d.udid))) continue;
      out.push({
        leaseId: row.id,
        state: row.state === 'GRANTED' ? 'granted' : 'waiting',
        createdBy: { type: row.createdByType, id: row.createdById },
        heartbeatFree: row.heartbeatFree,
        expiresAt: row.endsAt?.getTime() ?? null,
        waitUntil: row.state === 'WAITING' ? (row.waitUntil?.getTime() ?? null) : null,
        reason: row.reason,
        devices: devices.map((d) => ({
          udid: d.udid,
          host: d.host,
          name: d.name,
          platform: d.platform,
        })),
      });
    }
    return out;
  }

  /**
   * The device a session on this lease must take (ADR-0030): the member's, once granted. Only the
   * lease's creator may run sessions on it; another organisation's lease is unknown.
   */
  async binding(
    orgId: string,
    creator: { type: string; id: string } | null,
    leaseId: string,
    member: number | undefined,
  ): Promise<LeaseBinding> {
    const row = leaseId.length <= 128 ? await this.load(orgId, leaseId) : null;
    const fail = () =>
      new SdkLeaseError(
        403,
        'lease_not_held',
        `lease ${leaseId} is not active, or this session did not prove it holds it`,
      );
    if (!row || !creator || row.createdByType !== creator.type || row.createdById !== creator.id) {
      throw fail();
    }
    const current = await this.settle(row);
    if (current.state === 'WAITING') {
      throw new SdkLeaseError(
        409,
        'lease_waiting',
        `lease ${leaseId} is still waiting for its devices`,
      );
    }
    if (current.state !== 'GRANTED') throw fail();
    if (member === undefined && current.members.length > 1) {
      throw new SdkLeaseError(400, 'bad_request', 'name the lease member: xe:options.leaseMember');
    }
    const index = member ?? 0;
    const deviceId = current.members[index]?.deviceId;
    if (!Number.isInteger(index) || !deviceId) {
      throw new SdkLeaseError(400, 'bad_request', `lease ${leaseId} has no member ${index}`);
    }
    return { leaseId, deviceId };
  }

  /** Each granted member's device, in member order. */
  private async devicesOf(row: Row): Promise<LeasedDevice[]> {
    const live = await this.leases.listGroup(row.organizationId, row.id);
    const byId = new Map(live.map((l) => [l.device.id, l.device]));
    return row.members
      .map((m) => (m.deviceId ? byId.get(m.deviceId) : undefined))
      .filter((d): d is LeasedDevice => d !== undefined);
  }

  private async grantedNow(row: Row, token: string): Promise<GrantedBody> {
    const ids = row.members.map((m) => m.deviceId).filter((d): d is string => !!d);
    const devices: any[] = ids.length
      ? await this.db.device.findMany({
          where: { id: { in: ids }, organizationId: row.organizationId },
          select: {
            id: true,
            udid: true,
            host: true,
            platform: true,
            sdk: true,
            name: true,
            screenWidth: true,
            screenHeight: true,
            realDevice: true,
          },
        })
      : [];
    return this.granted(row, token, new Map(devices.map((d) => [d.id, d])));
  }

  /** The plugin's 201/200 body. Member 0 also fills the top-level fields. */
  private granted(row: Row, token: string, devices = new Map<string, any>()): GrantedBody {
    const members: GrantedMember[] = row.members.map((m, index) => {
      const d = (m.deviceId && devices.get(m.deviceId)) || {};
      const device: LeaseDevice = {
        udid: d.udid ?? '',
        host: d.host ?? '',
        ...(d.platform && { platform: d.platform }),
        ...(d.sdk && { sdk: d.sdk }),
        ...(d.name && { name: d.name }),
        screen: {
          ...(d.screenWidth && { width: d.screenWidth }),
          ...(d.screenHeight && { height: d.screenHeight }),
        },
        ...(typeof d.realDevice === 'boolean' && { realDevice: d.realDevice }),
      };
      return {
        index,
        device,
        allocatedPorts: {},
        appiumCapabilities: leaseCapabilities(row, token, index, m.filters.platform, device),
      };
    });
    const first = members[0];
    return {
      leaseId: row.id,
      leaseToken: token,
      status: 'granted',
      device: first.device,
      expiresAt: row.endsAt?.getTime() ?? 0,
      heartbeatSeconds: row.heartbeatSeconds,
      allocatedPorts: first.allocatedPorts,
      appiumCapabilities: first.appiumCapabilities,
      members,
    };
  }

  /**
   * Ends every lease taken under the agent sign-in `grantId` (ADR-0045), once it is revoked.
   * Answers how many ended now.
   */
  async endLeasesOfGrant(grantId: string, reason: string): Promise<number> {
    const rows: Row[] = await this.db.$queryRawUnsafe(
      `SELECT ${ROW} FROM sdk_leases WHERE grant_id = $1 AND state <> 'ENDED'`,
      grantId,
    );
    return this.endAll(rows, reason);
  }

  /**
   * Ends the agent leases (heartbeat-free, taken through `/xenon/mcp`, under a grant or a key) of
   * user `userId` in every organisation but `keepOrgIds`: a user who left an organisation, or every
   * one, holds no phone there through an agent. Answers how many ended now.
   */
  async endAgentLeasesOf(userId: string, keepOrgIds: string[], reason: string): Promise<number> {
    const rows: Row[] = await this.db.$queryRawUnsafe(
      `SELECT ${ROW} FROM sdk_leases
        WHERE created_by_type = 'user' AND created_by_id = $1 AND heartbeat_free
          AND state <> 'ENDED' AND NOT (organization_id = ANY($2::text[]))`,
      userId,
      keepOrgIds,
    );
    return this.endAll(rows, reason);
  }

  private async endAll(rows: Row[], reason: string): Promise<number> {
    let ended = 0;
    for (const row of rows) {
      const after = await this.end(row, reason);
      if (after.endReason === reason) ended++;
    }
    return ended;
  }

  /**
   * End what the clock or a lost device ended, without waiting for a client to ask: a wait that
   * ran out or missed its heartbeats, a granted lease whose reservations are gone, and a lease of
   * several devices one of which has been unplugged for LOST_AFTER_MS, or blocked or quarantined.
   * Also an agent's lease whose OAuth grant no longer stands (ADR-0045): revoking the grant ends
   * its leases at once, and this catches one that revocation missed (an acquire racing the
   * revoke, or a failure to end it then).
   */
  async sweep(): Promise<number> {
    const rows: (Row & { grantId: string | null })[] = await this.db.$queryRawUnsafe(
      `SELECT ${ROW}, grant_id AS "grantId" FROM sdk_leases WHERE state <> 'ENDED'
        ORDER BY created_at LIMIT 1000`,
    );
    const grantStands = new Map<string, boolean>();
    let ended = 0;
    for (const row of rows) {
      if (row.grantId && this.grantLive) {
        if (!grantStands.has(row.grantId)) {
          grantStands.set(row.grantId, await this.grantLive(row.grantId).catch(() => true));
        }
        if (!grantStands.get(row.grantId)) {
          await this.end(row, 'grant_revoked');
          ended++;
          continue;
        }
      }
      let current = await this.settle(row);
      if (current.state === 'GRANTED' && current.members.length > 1) {
        const lost = await this.lostMember(current);
        if (lost) current = await this.end(current, lost);
      }
      if (current.state === 'ENDED') ended++;
    }
    return ended;
  }

  private async lostMember(row: Row): Promise<string | null> {
    const ids = row.members.map((m) => m.deviceId ?? '');
    const rows: { id: string; udid: string; why: string | null }[] = await this.db.$queryRawUnsafe(
      `SELECT d.id, d.udid,
              CASE WHEN d.lifecycle_state IN ($2, $3) THEN lower(d.lifecycle_state)
                   WHEN d.connection_state = 'DISCONNECTED'
                        AND COALESCE(d.connection_changed_at, d."updatedAt")
                            <= ${NOW} - ($4::double precision * interval '1 millisecond')
                     THEN 'disconnected'
              END AS why
         FROM "Device" d WHERE d.id = ANY($1::text[])`,
      ids,
      DeviceState.MAINTENANCE,
      DeviceState.QUARANTINED,
      LOST_AFTER_MS,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [index, id] of ids.entries()) {
      const d = byId.get(id);
      if (!d) return `member ${index} removed`;
      if (d.why) return `member ${index} (${d.udid}) ${d.why}`;
    }
    return null;
  }

  start(intervalMs = 10_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweep().catch((err) => log.error(`SDK lease sweep failed: ${err}`));
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/**
 * What a session on the member needs: the device, and the lease in both spellings. The plugin's
 * `xe:options.leaseId`/`leaseToken`/`leaseMember` keep plugin clients working (pluginCompat
 * translates them, and drops the token); `xenon:lease` is the Hub's own name.
 */
function leaseCapabilities(
  row: Pick<Row, 'id' | 'buildId'>,
  token: string,
  index: number,
  platform: 'android' | 'ios',
  device: LeaseDevice,
): Record<string, unknown> {
  const ios = platform === 'ios';
  return {
    platformName: ios ? 'iOS' : 'Android',
    'appium:automationName': ios ? 'XCUITest' : 'UiAutomator2',
    ...(device.udid && { 'appium:udid': device.udid }),
    ...(device.name && { 'appium:deviceName': device.name }),
    ...(device.sdk && { 'appium:platformVersion': device.sdk }),
    'appium:newCommandTimeout': 120,
    'xenon:lease': row.id,
    'xenon:leaseMember': index,
    'xe:options': {
      leaseId: row.id,
      leaseToken: token,
      leaseMember: index,
      ...(row.buildId && { buildId: row.buildId }),
    },
  };
}
