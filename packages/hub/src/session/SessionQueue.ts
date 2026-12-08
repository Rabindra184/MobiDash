/**
 * The `session_requests` table: every device request on the v1 path, and the allocation queue.
 *
 * All timing uses the database clock, and a request is claimed with SKIP LOCKED before any
 * allocation work starts, so several Hub processes can drain one queue without handing a
 * request to two of them. Leases are only read here, for liveness through LeaseService's own
 * predicate (`liveOwnershipLeaseSql`); nothing here writes a lease or talks to a Node.
 *
 * A multi-device request (ADR-0022) is one row per member sharing `group_id`. Its members always
 * move together: only the lead (index 0) is ever claimed, and every transition below that names
 * one member applies to its whole group, so no member is ever queued, allocated or settled alone.
 */

import { liveOwnershipLeaseSql } from '../lease/LeaseService';

const NOW = `(now() AT TIME ZONE 'utc')`;
/** How long a released lease's session is left to the end that released it. */
const END_GRACE_S = 30;

export type SessionRequestState =
  | 'QUEUED'
  | 'DISPATCHING'
  | 'ALLOCATED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'CANCELLED'
  | 'ENDED'
  | 'EXPIRED';

export interface SessionRequest {
  id: string;
  /** The organisation the request was made in; its lease and history row carry it too. */
  organizationId: string;
  state: SessionRequestState;
  capabilities: Record<string, unknown>;
  priority: number;
  leaseTtlMs: number;
  attempts: number;
  failureReason: string | null;
  /** What the end of an ENDED request said of it. */
  endResult: 'success' | 'failed' | null;
  leaseId: string | null;
  /** `on` or `unavailable:<reason>` once allocated, when the request asked to be recorded. */
  recording: string | null;
  queuedAt: Date;
  deadlineAt: Date;
  /** Who asked (created_by_type / created_by_id), when recorded. */
  createdByType: string | null;
  createdById: string | null;
  /** Set on every member of a multi-device request. */
  groupId: string | null;
  groupIndex: number | null;
  groupRole: string | null;
  /** `session`, or `sdk_lease`: a waiting SDK lease's place in line (ADR-0030). */
  kind: SessionRequestKind;
  /** The queue writes this request's spans (a lease-only session, ADR-0040); false on /wd/hub. */
  traced: boolean;
  /** Its inbound W3C `traceparent`, normalised; null when it sent none. */
  traceParent: string | null;
  /** An Appium session of /wd/hub (ADR-0032). */
  webdriver: boolean;
  /** The dashboard's take control: its history row starts unkept. */
  manual: boolean;
  /** `team_limit` while its team holds all the devices it may (ADR-0056); else null. */
  waitingFor: WaitingFor | null;
}

export type WaitingFor = 'team_limit';

export type SessionRequestKind = 'session' | 'sdk_lease';

/** A claimed request: the lead row, and for a group every member in order (lead first). */
export type ClaimedRequest = SessionRequest & { members: SessionRequest[] };

export interface EnqueueRequest {
  id: string;
  capabilities: Record<string, unknown>;
  leaseTtlMs: number;
  /** How long the request may wait for a device before it times out. */
  queueTimeoutMs: number;
  /** Higher is served first. */
  priority?: number;
  organizationId: string;
  /** Who asked, stored as created_by_type / created_by_id. */
  createdBy?: { type: string; id: string };
  /**
   * Present on a lease-only session (ADR-0040): the queue writes its spans when it settles and
   * ends, parented by `traceParent` (the inbound context, normalised) when there is one.
   */
  trace?: { traceParent: string | null };
  /** An Appium session of /wd/hub (ADR-0032); stored as `webdriver`. */
  webdriver?: boolean;
  /** A person's take control; stored as `manual`. Never a group's or a lease's. */
  manual?: boolean;
}

export interface EnqueueGroupRequest extends Omit<
  EnqueueRequest,
  'id' | 'capabilities' | 'manual'
> {
  groupId: string;
  /** `sdk_lease` for a waiting SDK lease; `session` by default. */
  kind?: SessionRequestKind;
  /** In order; each member's id is its session id and lease owner. */
  members: { id: string; role: string; capabilities: Record<string, unknown> }[];
}

interface QueueDb {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

const COLUMNS = `id, organization_id AS "organizationId", state, capabilities, priority,
  lease_ttl_ms AS "leaseTtlMs", attempts, failure_reason AS "failureReason", lease_id AS "leaseId",
  end_result AS "endResult",
  recording, queued_at AS "queuedAt", deadline_at AS "deadlineAt",
  created_by_type AS "createdByType", created_by_id AS "createdById", group_id AS "groupId",
  group_index AS "groupIndex", group_role AS "groupRole", kind, traced,
  trace_parent AS "traceParent", waiting_for AS "waitingFor", webdriver, manual`;
/** The rows of the request `$1` names: itself, or every member of its group. */
const SAME_REQUEST = `(id = $1 OR group_id = (SELECT group_id FROM session_requests WHERE id = $1))`;
/** Queue order; a group sorts by its id, so all its members sit at one place in line. */
const ORDER_KEY = `coalesce(group_id, id)`;
/**
 * One slot of the fair line (ADR-0056): a request waits this much behind the last request of its
 * own team and priority that is still waiting, so another team's request that arrives meanwhile
 * is served between them.
 */
const FAIR_SLOT_MS = 1000;
/**
 * The `fair_at` of a request being stored: now, or one slot after the newest waiting request of
 * the same organisation, priority and team (no team is one team of its own), whichever is later.
 * `$org`, `$priority` and `$team` are SQL expressions.
 */
const fairAtSql = (org: string, priority: string, team: string) =>
  `greatest(${NOW}, coalesce((
     SELECT max(f.fair_at) + ${FAIR_SLOT_MS} * interval '1 millisecond' FROM session_requests f
      WHERE f.organization_id = ${org} AND f.priority = ${priority}
        AND f.state IN ('QUEUED', 'DISPATCHING')
        AND coalesce(f.capabilities->>'xenon:team', '') = coalesce(${team}, '')), ${NOW}))`;

export class SessionQueue {
  constructor(private readonly db: QueueDb) {}

  async enqueue(request: EnqueueRequest): Promise<SessionRequest> {
    const [row] = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `INSERT INTO session_requests (id, state, capabilities, priority, lease_ttl_ms, queued_at,
                                     fair_at, deadline_at, organization_id, created_by_type,
                                     created_by_id, traced, trace_parent, webdriver, manual)
       VALUES ($1, 'QUEUED', $2::jsonb, $3, $4, ${NOW},
               ${fairAtSql('$6', '$3', `($2::jsonb)->>'xenon:team'`)},
               ${NOW} + ($5::double precision * interval '1 millisecond'), $6, $7, $8, $9, $10,
               $11, $12)
       RETURNING ${COLUMNS}`,
      request.id,
      JSON.stringify(request.capabilities),
      request.priority ?? 0,
      Math.round(request.leaseTtlMs),
      request.queueTimeoutMs,
      request.organizationId,
      request.createdBy?.type ?? null,
      request.createdBy?.id ?? null,
      request.trace !== undefined,
      request.trace?.traceParent ?? null,
      request.webdriver ?? false,
      request.manual ?? false,
    );
    return row;
  }

  /** Store a multi-device request: every member at once, one position in line. */
  async enqueueGroup(request: EnqueueGroupRequest): Promise<SessionRequest[]> {
    const rows = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `INSERT INTO session_requests (id, state, capabilities, priority, lease_ttl_ms, queued_at,
                                     fair_at, deadline_at, organization_id, created_by_type,
                                     created_by_id, group_id, group_index, group_role, kind,
                                     traced, trace_parent)
       SELECT m.value->>'id', 'QUEUED', m.value->'capabilities', $2, $3, ${NOW},
              ${fairAtSql('$5', '$2', `($1::jsonb)->0->'capabilities'->>'xenon:team'`)},
              ${NOW} + ($4::double precision * interval '1 millisecond'), $5, $6, $7, $8,
              m.ord - 1, m.value->>'role', $9, $10, $11
         FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS m(value, ord)
       RETURNING ${COLUMNS}`,
      // One JSON parameter: Prisma does not bind arrays of JSON (or with nulls) reliably.
      JSON.stringify(request.members),
      request.priority ?? 0,
      Math.round(request.leaseTtlMs),
      request.queueTimeoutMs,
      request.organizationId,
      request.createdBy?.type ?? null,
      request.createdBy?.id ?? null,
      request.groupId,
      request.kind ?? 'session',
      request.trace !== undefined,
      request.trace?.traceParent ?? null,
    );
    return rows.sort((a, b) => a.groupIndex! - b.groupIndex!);
  }

  /**
   * Every member of a group in order, or [] when unknown or of another organisation. Only
   * session groups unless `kind` says otherwise: a waiting SDK lease is no session group.
   */
  async groupMembers(
    groupId: string,
    orgId: string,
    kind: SessionRequestKind = 'session',
  ): Promise<SessionRequest[]> {
    return this.db.$queryRawUnsafe<SessionRequest[]>(
      `SELECT ${COLUMNS} FROM session_requests
        WHERE group_id = $1 AND organization_id = $2 AND kind = $3 ORDER BY group_index`,
      groupId,
      orgId,
      kind,
    );
  }

  /**
   * Record the free devices a waiting group would take, one per member (null where none was
   * free). Requests behind the group are refused them until it is served or settles.
   */
  async hold(
    groupId: string,
    deviceIds: (string | null)[],
    /**
     * The team each member would be charged to, for a group waiting on its team's device limit
     * (ADR-0046); requests behind it count them against the team. Null or left out: none.
     */
    teamIds: (string | null)[] = [],
  ): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE session_requests s SET held_device_id = h.device_id,
                                     held_team_id = ($3::jsonb ->> (h.ord - 1)::int)
         FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS h(device_id, ord)
        WHERE s.group_id = $1 AND s.group_index = h.ord - 1`,
      groupId,
      JSON.stringify(deviceIds),
      JSON.stringify(teamIds),
    );
  }

  /**
   * Team capacity kept by waiting groups ahead of this request (ADR-0046): per team, how many
   * devices they wait to be charged. The grant counts them as if held, so a later request of the
   * same team cannot take the room a group ahead of it is waiting for.
   */
  async heldTeamsAhead(id: string): Promise<Record<string, number>> {
    const rows = await this.db.$queryRawUnsafe<{ teamId: string; n: number }[]>(
      `SELECT h.held_team_id AS "teamId", count(*)::int AS n
         FROM session_requests h, session_requests me
        WHERE me.id = $1 AND h.held_team_id IS NOT NULL
          AND h.state IN ('QUEUED', 'DISPATCHING') AND h.deadline_at > ${NOW}
          AND h.organization_id = me.organization_id
          AND h.group_id IS DISTINCT FROM me.group_id
          AND (h.priority > me.priority
               OR (h.priority = me.priority
                   AND (h.fair_at, h.queued_at, coalesce(h.group_id, h.id))
                       < (me.fair_at, me.queued_at, coalesce(me.group_id, me.id))))
        GROUP BY h.held_team_id`,
      id,
    );
    return Object.fromEntries(rows.map((r) => [r.teamId, r.n]));
  }

  /** Team capacity kept by every waiting group of the organisation (ADR-0046), per team. */
  async heldTeamsInOrg(orgId: string): Promise<Record<string, number>> {
    const rows = await this.db.$queryRawUnsafe<{ teamId: string; n: number }[]>(
      `SELECT held_team_id AS "teamId", count(*)::int AS n FROM session_requests
        WHERE organization_id = $1 AND held_team_id IS NOT NULL
          AND state IN ('QUEUED', 'DISPATCHING') AND deadline_at > ${NOW}
        GROUP BY held_team_id`,
      orgId,
    );
    return Object.fromEntries(rows.map((r) => [r.teamId, r.n]));
  }

  /**
   * Devices held by waiting groups ahead of this request in line (ADR-0022): it must not take
   * them. A group's own holds never count against itself.
   */
  async heldAhead(id: string): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<{ deviceId: string }[]>(
      `SELECT DISTINCT h.held_device_id AS "deviceId"
         FROM session_requests h, session_requests me
        WHERE me.id = $1 AND h.held_device_id IS NOT NULL
          AND h.state IN ('QUEUED', 'DISPATCHING') AND h.deadline_at > ${NOW}
          AND h.organization_id = me.organization_id
          AND h.group_id IS DISTINCT FROM me.group_id
          AND (h.priority > me.priority
               OR (h.priority = me.priority
                   AND (h.fair_at, h.queued_at, coalesce(h.group_id, h.id))
                       < (me.fair_at, me.queued_at, coalesce(me.group_id, me.id))))`,
      id,
    );
    return rows.map((r) => r.deviceId);
  }

  /**
   * Every device a waiting request of the organisation is holding. A request that does not wait
   * (an SDK lease with `waitMs` 0) counts as the last in line, so it must not take any of them.
   */
  async heldInOrg(orgId: string): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<{ deviceId: string }[]>(
      `SELECT DISTINCT held_device_id AS "deviceId" FROM session_requests
        WHERE organization_id = $1 AND held_device_id IS NOT NULL
          AND state IN ('QUEUED', 'DISPATCHING') AND deadline_at > ${NOW}`,
      orgId,
    );
    return rows.map((r) => r.deviceId);
  }

  /**
   * The request, or null when it is unknown or (with `orgId`) belongs to another organisation.
   * A session request only unless `kind` says otherwise: an SDK lease's place in line is not a
   * session, and no session route may read it.
   */
  async get(
    id: string,
    orgId?: string,
    kind: SessionRequestKind = 'session',
  ): Promise<SessionRequest | null> {
    const rows = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `SELECT ${COLUMNS} FROM session_requests
        WHERE id = $1 AND ($2::text IS NULL OR organization_id = $2) AND kind = $3`,
      id,
      orgId ?? null,
      kind,
    );
    return rows[0] ?? null;
  }

  /**
   * Time out every queued request whose deadline has passed. Returns them as they now stand, so
   * the caller can say so (and trace them) without reading them again.
   */
  async timeOutOverdue(): Promise<SessionRequest[]> {
    return this.db.$queryRawUnsafe<SessionRequest[]>(
      `UPDATE session_requests
          SET state = 'TIMED_OUT', settled_at = ${NOW}, failure_reason = 'no device in time'
        WHERE state = 'QUEUED' AND deadline_at <= ${NOW}
        RETURNING ${COLUMNS}`,
    );
  }

  /**
   * Put back requests a Hub process claimed and then abandoned (it crashed mid-allocation).
   * The caller must release any lease those requests' sessions still hold.
   */
  async requeueAbandoned(olderThanMs: number): Promise<{ id: string; organizationId: string }[]> {
    const rows = await this.db.$queryRawUnsafe<{ id: string; organizationId: string }[]>(
      `UPDATE session_requests
          SET state = 'QUEUED', claimed_at = NULL, waiting_for = NULL
        WHERE state = 'DISPATCHING'
          AND claimed_at < ${NOW} - ($1::double precision * interval '1 millisecond')
        RETURNING id, organization_id AS "organizationId"`,
      olderThanMs,
    );
    return rows;
  }

  /**
   * The database's time now, as `claimNext` takes it: as text, which keeps its precision, and a
   * millisecond late, since `queued_at` is stored rounded to one.
   */
  async passStart(): Promise<string> {
    const [row] = await this.db.$queryRawUnsafe<{ at: string }[]>(
      `SELECT (${NOW} + interval '1 millisecond')::text AS at`,
    );
    return row.at;
  }

  /**
   * Claim the next queued request: highest priority first, then its place in the fair line
   * (ADR-0056, arrival order within a team). `skip` lists requests already tried in this pass,
   * and `until` (`passStart`) leaves out those that arrived after it began. Returns null when the
   * queue has nothing else to offer.
   */
  async claimNext(skip: string[], until: string | null = null): Promise<ClaimedRequest | null> {
    // Only a lead is picked, so two processes never lock two members of one group crosswise.
    const rows = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `WITH next AS (
         SELECT id AS next_id, group_id AS next_group FROM session_requests
          WHERE state = 'QUEUED' AND deadline_at > ${NOW}
            AND (group_id IS NULL OR group_index = 0)
            AND id <> ALL($1::text[])
            AND ($2::text IS NULL OR queued_at <= $2::timestamp)
          ORDER BY priority DESC, fair_at ASC, queued_at ASC, ${ORDER_KEY} ASC
          LIMIT 1
            FOR UPDATE SKIP LOCKED)
       UPDATE session_requests s
          SET state = 'DISPATCHING', claimed_at = ${NOW}
         FROM next
        WHERE s.state = 'QUEUED'
          AND (s.id = next.next_id OR s.group_id = next.next_group)
        RETURNING ${COLUMNS}`,
      skip,
      until,
    );
    if (!rows.length) return null;
    const members = rows.sort((a, b) => (a.groupIndex ?? 0) - (b.groupIndex ?? 0));
    return { ...members[0], members };
  }

  /**
   * The claimed request got its device. False when it was no longer this caller's to move (a
   * slow pass whose claim another Hub returned to the queue).
   */
  async markAllocated(
    id: string,
    leaseId: string,
    recording: string | null = null,
  ): Promise<boolean> {
    return (await this.markAllAllocated([{ id, leaseId, recording }])).length > 0;
  }

  /**
   * Every member of a claimed group got its device: all move to ALLOCATED in one statement.
   * Returns the ids this call moved.
   */
  async markAllAllocated(
    members: { id: string; leaseId: string; recording: string | null }[],
  ): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE session_requests s
          SET state = 'ALLOCATED', lease_id = m.lease_id, recording = m.recording,
              claimed_at = NULL, held_device_id = NULL, held_team_id = NULL, settled_at = ${NOW}
         FROM jsonb_to_recordset($1::jsonb) AS m(id text, lease_id text, recording text)
        WHERE s.id = m.id AND s.state = 'DISPATCHING'
       RETURNING s.id`,
      JSON.stringify(
        members.map((m) => ({ id: m.id, lease_id: m.leaseId, recording: m.recording })),
      ),
    );
    return rows.map((r) => r.id);
  }

  /**
   * The claimed request found no free device: back in line, position unchanged. `waitingFor`
   * says why when the person could act on it (their team's device limit), else it is cleared.
   */
  async unclaim(id: string, waitingFor: WaitingFor | null = null): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE session_requests SET state = 'QUEUED', claimed_at = NULL, waiting_for = $2
        WHERE ${SAME_REQUEST} AND state = 'DISPATCHING'`,
      id,
      waitingFor,
    );
  }

  /**
   * A Node refused or did not answer the grant. The request goes back in line until it has
   * used `maxAttempts`, then fails. Returns the resulting state, or null when the request was no
   * longer this caller's to move (another Hub returned its claim to the queue).
   */
  async recordFailedGrant(
    id: string,
    reason: string,
    maxAttempts: number,
  ): Promise<SessionRequestState | null> {
    const rows = await this.db.$queryRawUnsafe<{ state: SessionRequestState }[]>(
      `UPDATE session_requests
          SET attempts = attempts + 1,
              failure_reason = $2,
              claimed_at = NULL, waiting_for = NULL,
              state = CASE WHEN attempts + 1 >= $3 THEN 'FAILED' ELSE 'QUEUED' END,
              settled_at = CASE WHEN attempts + 1 >= $3 THEN ${NOW} ELSE NULL END
        WHERE ${SAME_REQUEST} AND state = 'DISPATCHING'
        RETURNING state`,
      id,
      reason,
      maxAttempts,
    );
    return rows[0]?.state ?? null;
  }

  /**
   * Allocated session requests (never an SDK lease's) that no longer hold a live ownership
   * lease, read as LeaseService reads one: their lease ran out or was ended and nobody has
   * closed them yet. A lease released in the last END_GRACE_S seconds holds its request back.
   * At most `limit`, oldest first; one row per request, so a group shows each member whose lease
   * is gone.
   */
  async allocatedWithoutLease(
    limit: number,
  ): Promise<{ id: string; organizationId: string; groupId: string | null }[]> {
    return this.db.$queryRawUnsafe(
      `SELECT r.id, r.organization_id AS "organizationId", r.group_id AS "groupId"
         FROM session_requests r
        WHERE r.state = 'ALLOCATED' AND r.kind = 'session'
          AND NOT EXISTS (
            SELECT 1 FROM device_leases l
             WHERE l.owner_type = 'session' AND l.owner_id = r.id
               AND l.organization_id = r.organization_id
               AND ${liveOwnershipLeaseSql('l')})
          -- A lease released moments ago may be a session being ended by a Hub still running
          -- the older end() (release, then finish): leave it to that end, with its own result.
          AND NOT EXISTS (
            SELECT 1 FROM device_leases x
             WHERE x.owner_type = 'session' AND x.owner_id = r.id
               AND x.organization_id = r.organization_id
               AND x.released_at > ${NOW} - interval '${END_GRACE_S} seconds')
        ORDER BY r.queued_at, r.id
        LIMIT $1`,
      limit,
    );
  }

  /**
   * Move a request (every member, for a group) to a final state, only from one of `from`.
   * Returns whether it moved.
   */
  async finish(
    id: string,
    from: SessionRequestState[],
    to: Extract<SessionRequestState, 'CANCELLED' | 'ENDED' | 'EXPIRED' | 'FAILED'>,
    reason: string | null = null,
    endResult: SessionRequest['endResult'] = null,
  ): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE session_requests
          SET state = $3, settled_at = ${NOW}, failure_reason = COALESCE($4, failure_reason),
              end_result = $5
        WHERE ${SAME_REQUEST} AND state = ANY($2::text[])
        RETURNING id`,
      id,
      from,
      to,
      reason,
      endResult,
    );
    return rows.length > 0;
  }

  /**
   * How many requests of the same organisation are ahead of this one, or null when it is not
   * waiting. Other organisations' requests never compete for this one's devices, and counting
   * them would show their queue depth.
   */
  async positionOf(id: string): Promise<number | null> {
    const rows = await this.db.$queryRawUnsafe<{ ahead: bigint }[]>(
      `SELECT count(*) AS ahead
         FROM session_requests other, session_requests me
        WHERE me.id = $1 AND me.state IN ('QUEUED', 'DISPATCHING')
          AND other.state IN ('QUEUED', 'DISPATCHING') AND other.id <> me.id
          AND other.organization_id = me.organization_id
          -- A group is one request in line: only its lead counts.
          AND (other.group_id IS NULL OR other.group_index = 0)
          AND (me.group_id IS NULL OR other.group_id IS DISTINCT FROM me.group_id)
          AND (other.priority > me.priority
               OR (other.priority = me.priority
                   AND (other.fair_at, other.queued_at, coalesce(other.group_id, other.id))
                       < (me.fair_at, me.queued_at, coalesce(me.group_id, me.id))))
        GROUP BY me.id`,
      id,
    );
    return rows[0] ? Number(rows[0].ahead) : null;
  }
}
