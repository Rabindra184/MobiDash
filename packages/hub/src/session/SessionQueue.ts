/**
 * The `session_requests` table: every device request on the v1 path, and the allocation queue.
 *
 * All timing uses the database clock, and a request is claimed with SKIP LOCKED before any
 * allocation work starts, so several Hub processes can drain one queue without handing a
 * request to two of them. Nothing here touches leases or Nodes.
 */

const NOW = `(now() AT TIME ZONE 'utc')`;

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
  leaseId: string | null;
  /** `on` or `unavailable:<reason>` once allocated, when the request asked to be recorded. */
  recording: string | null;
  queuedAt: Date;
  deadlineAt: Date;
  /** Who asked (created_by_type / created_by_id), when recorded. */
  createdByType: string | null;
  createdById: string | null;
}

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
}

interface QueueDb {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

const COLUMNS = `id, organization_id AS "organizationId", state, capabilities, priority,
  lease_ttl_ms AS "leaseTtlMs", attempts, failure_reason AS "failureReason", lease_id AS "leaseId",
  recording, queued_at AS "queuedAt", deadline_at AS "deadlineAt",
  created_by_type AS "createdByType", created_by_id AS "createdById"`;

export class SessionQueue {
  constructor(private readonly db: QueueDb) {}

  async enqueue(request: EnqueueRequest): Promise<SessionRequest> {
    const [row] = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `INSERT INTO session_requests (id, state, capabilities, priority, lease_ttl_ms, queued_at,
                                     deadline_at, organization_id, created_by_type,
                                     created_by_id)
       VALUES ($1, 'QUEUED', $2::jsonb, $3, $4, ${NOW},
               ${NOW} + ($5::double precision * interval '1 millisecond'), $6, $7, $8)
       RETURNING ${COLUMNS}`,
      request.id,
      JSON.stringify(request.capabilities),
      request.priority ?? 0,
      Math.round(request.leaseTtlMs),
      request.queueTimeoutMs,
      request.organizationId,
      request.createdBy?.type ?? null,
      request.createdBy?.id ?? null,
    );
    return row;
  }

  /** The request, or null when it is unknown or (with `orgId`) belongs to another organisation. */
  async get(id: string, orgId?: string): Promise<SessionRequest | null> {
    const rows = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `SELECT ${COLUMNS} FROM session_requests
        WHERE id = $1 AND ($2::text IS NULL OR organization_id = $2)`,
      id,
      orgId ?? null,
    );
    return rows[0] ?? null;
  }

  /** Time out every queued request whose deadline has passed. Returns their ids. */
  async timeOutOverdue(): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE session_requests
          SET state = 'TIMED_OUT', settled_at = ${NOW}, failure_reason = 'no device in time'
        WHERE state = 'QUEUED' AND deadline_at <= ${NOW}
        RETURNING id`,
    );
    return rows.map((r) => r.id);
  }

  /**
   * Put back requests a Hub process claimed and then abandoned (it crashed mid-allocation).
   * The caller must release any lease those requests' sessions still hold.
   */
  async requeueAbandoned(olderThanMs: number): Promise<{ id: string; organizationId: string }[]> {
    const rows = await this.db.$queryRawUnsafe<{ id: string; organizationId: string }[]>(
      `UPDATE session_requests
          SET state = 'QUEUED', claimed_at = NULL
        WHERE state = 'DISPATCHING'
          AND claimed_at < ${NOW} - ($1::double precision * interval '1 millisecond')
        RETURNING id, organization_id AS "organizationId"`,
      olderThanMs,
    );
    return rows;
  }

  /**
   * Claim the next queued request: highest priority first, then oldest. `skip` lists requests
   * already tried in this pass. Returns null when the queue has nothing else to offer.
   */
  async claimNext(skip: string[]): Promise<SessionRequest | null> {
    const rows = await this.db.$queryRawUnsafe<SessionRequest[]>(
      `UPDATE session_requests
          SET state = 'DISPATCHING', claimed_at = ${NOW}
        WHERE id = (SELECT id FROM session_requests
                     WHERE state = 'QUEUED' AND deadline_at > ${NOW}
                       AND id <> ALL($1::text[])
                     ORDER BY priority DESC, queued_at ASC, id ASC
                     LIMIT 1
                       FOR UPDATE SKIP LOCKED)
        RETURNING ${COLUMNS}`,
      skip,
    );
    return rows[0] ?? null;
  }

  /** The claimed request got its device. */
  async markAllocated(id: string, leaseId: string, recording: string | null = null): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE session_requests
          SET state = 'ALLOCATED', lease_id = $2, recording = $3, claimed_at = NULL,
              settled_at = ${NOW}
        WHERE id = $1 AND state = 'DISPATCHING'`,
      id,
      leaseId,
      recording,
    );
  }

  /** The claimed request found no free device: back in line, position unchanged. */
  async unclaim(id: string): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE session_requests SET state = 'QUEUED', claimed_at = NULL
        WHERE id = $1 AND state = 'DISPATCHING'`,
      id,
    );
  }

  /**
   * A Node refused or did not answer the grant. The request goes back in line until it has
   * used `maxAttempts`, then fails. Returns the resulting state.
   */
  async recordFailedGrant(
    id: string,
    reason: string,
    maxAttempts: number,
  ): Promise<SessionRequestState> {
    const rows = await this.db.$queryRawUnsafe<{ state: SessionRequestState }[]>(
      `UPDATE session_requests
          SET attempts = attempts + 1,
              failure_reason = $2,
              claimed_at = NULL,
              state = CASE WHEN attempts + 1 >= $3 THEN 'FAILED' ELSE 'QUEUED' END,
              settled_at = CASE WHEN attempts + 1 >= $3 THEN ${NOW} ELSE NULL END
        WHERE id = $1 AND state = 'DISPATCHING'
        RETURNING state`,
      id,
      reason,
      maxAttempts,
    );
    return rows[0]?.state ?? 'FAILED';
  }

  /** Move a request to a final state, only from one of `from`. Returns whether it moved. */
  async finish(
    id: string,
    from: SessionRequestState[],
    to: Extract<SessionRequestState, 'CANCELLED' | 'ENDED' | 'EXPIRED' | 'FAILED'>,
    reason: string | null = null,
  ): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE session_requests
          SET state = $3, settled_at = ${NOW}, failure_reason = COALESCE($4, failure_reason)
        WHERE id = $1 AND state = ANY($2::text[])
        RETURNING id`,
      id,
      from,
      to,
      reason,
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
          AND (other.priority > me.priority
               OR (other.priority = me.priority
                   AND (other.queued_at, other.id) < (me.queued_at, me.id)))
        GROUP BY me.id`,
      id,
    );
    return rows[0] ? Number(rows[0].ahead) : null;
  }
}
