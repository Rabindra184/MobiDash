import {
  ConnectionState,
  DeviceEvent,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon/core';
import { deviceCauseTx, type DeviceCause } from '../device/deviceHistory';
import { noDuplicateClaim } from '../device/identity';

const log = createLogger('LeaseService');

/**
 * Postgres-owned device leases with fencing tokens (docs/adr/0004).
 *
 * A row in `device_leases` is the only statement of who owns a device. Every decision is made
 * inside one transaction against the database clock, so the service is correct with several
 * Hub processes and survives restarts.
 */

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;
/** Who is using the device right now: one automation session at a time. */
const OWNERSHIP = 'OWNERSHIP';
/** Who the device is set aside for. Only that owner's sessions may take OWNERSHIP of it. */
const RESERVATION = 'RESERVATION';
export type LeaseKind = typeof OWNERSHIP | typeof RESERVATION;
const TX_OPTIONS = { maxWait: 10_000, timeout: 10_000 };

const LEASE_FIELDS: [column: string, property: string][] = [
  ['id', 'id'],
  ['device_id', 'deviceId'],
  ['kind', 'kind'],
  ['state', 'state'],
  ['fencing_token', 'fencingToken'],
  ['owner_type', 'ownerType'],
  ['owner_id', 'ownerId'],
  ['acquired_at', 'acquiredAt'],
  ['renewed_at', 'renewedAt'],
  ['expires_at', 'expiresAt'],
  ['released_at', 'releasedAt'],
  ['release_reason', 'releaseReason'],
  ['note', 'note'],
];
const leaseColumns = (prefix = ''): string =>
  LEASE_FIELDS.map(([column, property]) => `${prefix}${column} AS "${property}"`).join(', ');
const LEASE_COLUMNS = leaseColumns();
const DEVICE_JSON = `json_build_object('id', d.id, 'udid', d.udid, 'host', d.host,
  'nodeId', d.node_id, 'platform', d.platform, 'sdk', d.sdk, 'name', d.name)`;

export interface LeaseTx {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface LeaseDb extends LeaseTx {
  $transaction<T>(fn: (tx: LeaseTx) => Promise<T>, options?: typeof TX_OPTIONS): Promise<T>;
}

export interface Lease {
  id: string;
  deviceId: string;
  kind: string;
  state: 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'REVOKED';
  /** Monotonic across all leases. Compare as bigint, never as number. */
  fencingToken: bigint;
  ownerType: string;
  ownerId: string;
  acquiredAt: Date;
  renewedAt: Date;
  expiresAt: Date;
  releasedAt: Date | null;
  releaseReason: string | null;
  /** Free text from whoever took the lease, e.g. why a device is reserved. */
  note: string | null;
}

export interface LeasedDevice {
  id: string;
  udid: string;
  host: string;
  nodeId: string | null;
  platform: string | null;
  sdk: string | null;
  name: string | null;
}

export interface LeaseOwner {
  /** What holds the lease: "session", "execution", "user". */
  type: string;
  id: string;
}

export interface AcquireRequest {
  owner: LeaseOwner;
  ttlMs: number;
  platform?: string;
  /** Matches devices whose OS version starts with this, e.g. "17" or "17.4". */
  versionPrefix?: string;
  udid?: string;
  /** Device must carry every tag. */
  tags?: string[];
  /** Model and manufacturer as the Node reported them, compared case-insensitively. */
  model?: string;
  manufacturer?: string;
  /** Name of a device group of the organisation: only its devices. */
  group?: string;
  /** Name of a device pool of the organisation: only its devices. */
  pool?: string;
  /** The device's reported capabilities must contain every name; an unknown list never does. */
  capabilities?: string[];
  /**
   * Who asked (docs/adr/0020). A pooled device goes only to a member of its pool, so without a
   * creator no pooled device is granted.
   */
  creator?: { type: string; id: string } | null;
  /** Only this organisation's devices are considered; the lease is stamped with it. */
  organizationId: string;
  /**
   * Reservation owner the caller acts for. Their reserved devices become eligible and are
   * preferred; without it, reserved devices are never granted.
   */
  reservedBy?: string;
}

export interface ReserveRequest {
  /** The device must belong to this organisation; the reservation is stamped with it. */
  organizationId: string;
  udid: string;
  /** Who the device is held for. */
  reservedBy: string;
  /** The holder's actor type (`user`, `service_account`, `bootstrap`); a pooled device needs it. */
  reservedByType?: string;
  ttlMs: number;
  note?: string;
}

export interface AcquireResult {
  lease: Lease;
  device: LeasedDevice;
}

/** The caller no longer holds the lease: wrong token, released, or expired. */
export class LeaseNotHeldError extends Error {
  constructor(
    readonly leaseId: string,
    readonly fencingToken: bigint,
  ) {
    super(`Lease ${leaseId} is not held with fencing token ${fencingToken}`);
    this.name = 'LeaseNotHeldError';
  }
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { meta?: { code?: unknown }; message?: string };
  return String(e?.meta?.code) === '23505' || /23505|unique constraint/i.test(e?.message ?? '');
}

/** The command a Node must list in `supported_commands` for its devices to be cleaned. */
export const CLEANUP_COMMAND = 'device.cleanup';

/**
 * Where a device in CLEANUP goes once it is clean: AVAILABLE, or RESERVED when a reservation is
 * still live for it, so it goes back to its owner rather than to the general pool. Call with the
 * device row locked. Returns `state` unchanged when it is not CLEANUP.
 */
export async function stateAfterCleanupTx(
  tx: LeaseTx,
  deviceId: string,
  state: DeviceState,
): Promise<DeviceState> {
  if (!canTransition(state, DeviceEvent.CLEANUP_SUCCEEDED)) return state;
  let next = transition(state, DeviceEvent.CLEANUP_SUCCEEDED);
  const reserved = await tx.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM device_leases
      WHERE device_id = $1 AND kind = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}`,
    deviceId,
    RESERVATION,
  );
  if (reserved[0] && canTransition(next, DeviceEvent.RESERVE)) {
    next = transition(next, DeviceEvent.RESERVE);
  }
  return next;
}

export class LeaseService {
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(private readonly db: LeaseDb) {}

  /**
   * Grant the least-recently-used matching device, or return null when none is free.
   * Concurrent callers never receive the same device.
   */
  async acquire(request: AcquireRequest): Promise<AcquireResult | null> {
    if (!(request.ttlMs > 0)) throw new Error('ttlMs must be positive');
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction((tx) => this.acquireTx(tx, request), TX_OPTIONS);
      } catch (err) {
        // The partial unique index is the backstop if two transactions pick one device.
        if (!isUniqueViolation(err) || attempt >= 2) throw err;
      }
    }
  }

  private async acquireTx(tx: LeaseTx, request: AcquireRequest): Promise<AcquireResult | null> {
    // An overdue lease the sweeper has not reached yet must not block a new grant.
    await this.expireDueTx(tx);

    const tags = request.tags?.length ? JSON.stringify(request.tags) : null;
    const capabilities = request.capabilities?.length ? JSON.stringify(request.capabilities) : null;
    const candidates = await tx.$queryRawUnsafe<(LeasedDevice & { lifecycleState: string })[]>(
      `SELECT d.id, d.udid, d.host, d.node_id AS "nodeId", d.platform, d.sdk, d.name,
              d.lifecycle_state AS "lifecycleState"
         FROM "Device" d
         -- Pool membership is by udid within the organisation (docs/adr/0020).
         LEFT JOIN device_pool_devices pd
                ON pd.organization_id = d.organization_id AND pd.udid = d.udid
        WHERE ((d.lifecycle_state = $1
                AND NOT EXISTS (SELECT 1 FROM device_leases r
                                 WHERE r.device_id = d.id AND r.kind = '${RESERVATION}'
                                   AND r.state = 'ACTIVE'
                                   AND ($8::text IS NULL OR r.owner_id <> $8)))
            OR ($8::text IS NOT NULL AND d.lifecycle_state = '${DeviceState.RESERVED}'
                AND EXISTS (SELECT 1 FROM device_leases r
                             WHERE r.device_id = d.id AND r.kind = '${RESERVATION}'
                               AND r.state = 'ACTIVE' AND r.owner_id = $8)))
          AND ($2::text IS NULL OR lower(d.platform) = lower($2))
          AND ($3::text IS NULL OR starts_with(d.sdk, $3))
          AND ($4::text IS NULL OR d.udid = $4)
          AND d.organization_id = $5
          -- Unplugged, not ready, or its Node is gone: never handed out, whatever its lifecycle.
          AND d.connection_state = '${ConnectionState.CONNECTED}'
          -- Still holds an earlier session's data (ADR-0013): never handed out.
          AND d.cleanup_id IS NULL
          -- Another row of the same phone has a claim on it (XEN-104): never handed out.
          AND ${noDuplicateClaim('d')}
          AND ($6::text IS NULL OR CASE WHEN pg_input_is_valid(d.tags, 'jsonb')
                                        THEN d.tags::jsonb @> $6::jsonb ELSE false END)
          AND NOT EXISTS (SELECT 1 FROM device_leases l
                           WHERE l.device_id = d.id AND l.kind = $7 AND l.state = 'ACTIVE')
          AND ($9::text IS NULL OR lower(d.model) = lower($9))
          AND ($10::text IS NULL OR lower(d.manufacturer) = lower($10))
          AND ($11::text IS NULL OR EXISTS (
                SELECT 1 FROM device_group_devices gd
                  JOIN device_groups g ON g.id = gd.group_id
                 WHERE g.organization_id = $5 AND g.name = $11
                   AND gd.organization_id = d.organization_id AND gd.udid = d.udid))
          AND ($12::text IS NULL OR pd.pool_id = (SELECT p.id FROM device_pools p
                                                   WHERE p.organization_id = $5 AND p.name = $12))
          -- A pooled device only ever goes to a member of its pool, whatever else was asked.
          AND (pd.pool_id IS NULL OR EXISTS (
                SELECT 1 FROM device_pool_members m
                 WHERE m.pool_id = pd.pool_id AND m.actor_type = $13 AND m.actor_id = $14))
          -- Unknown capabilities (an older Node) never match a request that names some.
          AND ($15::text IS NULL OR CASE WHEN pg_input_is_valid(d.reported_capabilities, 'jsonb')
                                         THEN d.reported_capabilities::jsonb @> $15::jsonb
                                         ELSE false END)
        ORDER BY (d.lifecycle_state = '${DeviceState.RESERVED}') DESC,
                 -- Members get their pool's devices only once the shared ones are taken.
                 (pd.pool_id IS NULL) DESC,
                 d.last_leased_at ASC NULLS FIRST, d.udid ASC
        LIMIT 1
          FOR UPDATE OF d SKIP LOCKED`,
      DeviceState.AVAILABLE,
      request.platform ?? null,
      request.versionPrefix ?? null,
      request.udid ?? null,
      request.organizationId,
      tags,
      OWNERSHIP,
      request.reservedBy ?? null,
      request.model ?? null,
      request.manufacturer ?? null,
      request.group ?? null,
      request.pool ?? null,
      request.creator?.type ?? null,
      request.creator?.id ?? null,
      capabilities,
    );
    const candidate = candidates[0];
    if (!candidate) return null;

    const { lifecycleState, ...device } = candidate;
    const [lease] = await tx.$queryRawUnsafe<Lease[]>(
      `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                                  organization_id, expires_at)
       VALUES (gen_random_uuid()::text, $1, $2, 'ACTIVE', $3, $4, $5,
               ${NOW} + ($6::double precision * interval '1 millisecond'))
       RETURNING ${LEASE_COLUMNS}`,
      device.id,
      OWNERSHIP,
      request.owner.type,
      request.owner.id,
      request.organizationId,
      request.ttlMs,
    );
    await deviceCauseTx(tx, {
      cause: 'lease.acquired',
      event: DeviceEvent.LEASE,
      ref: lease.id,
      reason: `${request.owner.type}:${request.owner.id}`,
    });
    // Updating the device row in the same transaction is what makes a concurrent acquire,
    // which locked this row after we committed, re-check its state and skip it.
    await tx.$queryRawUnsafe(
      `UPDATE "Device" SET lifecycle_state = $2, last_leased_at = ${NOW}, "updatedAt" = ${NOW}
        WHERE id = $1`,
      device.id,
      transition(lifecycleState as DeviceState, DeviceEvent.LEASE),
    );
    log.info(
      `Leased device ${device.udid} to ${request.owner.type}:${request.owner.id} (token ${lease.fencingToken})`,
    );
    return { lease, device };
  }

  /**
   * Set one device aside for an owner. Returns null when the device is unknown, in use, or
   * already reserved. The device stays RESERVED between that owner's sessions until the
   * reservation is released or runs out.
   */
  async reserve(request: ReserveRequest): Promise<AcquireResult | null> {
    if (!(request.ttlMs > 0)) throw new Error('ttlMs must be positive');
    try {
      return await this.db.$transaction(async (tx) => {
        await this.expireDueTx(tx);
        const candidates = await tx.$queryRawUnsafe<LeasedDevice[]>(
          `SELECT d.id, d.udid, d.host, d.node_id AS "nodeId", d.platform, d.sdk, d.name
             FROM "Device" d
            WHERE d.udid = $1 AND d.lifecycle_state = $2 AND d.organization_id = $3
              AND d.connection_state = '${ConnectionState.CONNECTED}'
              AND d.cleanup_id IS NULL
              -- The duplicate-identity rule of acquire (XEN-104).
              AND ${noDuplicateClaim('d')}
              -- The pool rule of acquire: a pooled device is reserved only for a member.
              AND NOT EXISTS (
                    SELECT 1 FROM device_pool_devices pd
                     WHERE pd.organization_id = d.organization_id AND pd.udid = d.udid
                       AND NOT EXISTS (SELECT 1 FROM device_pool_members m
                                        WHERE m.pool_id = pd.pool_id AND m.actor_type = $4
                                          AND m.actor_id = $5))
              AND NOT EXISTS (SELECT 1 FROM device_leases l
                               WHERE l.device_id = d.id AND l.state = 'ACTIVE')
            LIMIT 1
              FOR UPDATE OF d`,
          // Wait for the row rather than SKIP LOCKED: this names one device, so skipping it while
          // a reconcile briefly holds the row would report a free device as busy.
          request.udid,
          DeviceState.AVAILABLE,
          request.organizationId,
          request.reservedByType ?? null,
          request.reservedBy,
        );
        const device = candidates[0];
        if (!device) return null;
        const [lease] = await tx.$queryRawUnsafe<Lease[]>(
          `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id, note,
                                      organization_id, expires_at)
           VALUES (gen_random_uuid()::text, $1, $2, 'ACTIVE', 'reservation', $3, $4, $6,
                   ${NOW} + ($5::double precision * interval '1 millisecond'))
           RETURNING ${LEASE_COLUMNS}`,
          device.id,
          RESERVATION,
          request.reservedBy,
          request.note ?? null,
          request.ttlMs,
          request.organizationId,
        );
        await deviceCauseTx(tx, {
          cause: 'reservation.created',
          event: DeviceEvent.RESERVE,
          ref: lease.id,
          reason: request.note ?? null,
        });
        await tx.$queryRawUnsafe(
          `UPDATE "Device" SET lifecycle_state = $2, "updatedAt" = ${NOW} WHERE id = $1`,
          device.id,
          transition(DeviceState.AVAILABLE, DeviceEvent.RESERVE),
        );
        log.info(`Reserved device ${device.udid} for ${request.reservedBy}`);
        return { lease, device };
      }, TX_OPTIONS);
    } catch (err) {
      // Lost a race for the same device: it is reserved, just not by this caller.
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  /** Extend a lease the caller still holds. Throws LeaseNotHeldError otherwise. */
  async renew(leaseId: string, fencingToken: bigint, ttlMs: number): Promise<Lease> {
    if (!(ttlMs > 0)) throw new Error('ttlMs must be positive');
    const rows = await this.db.$queryRawUnsafe<Lease[]>(
      `UPDATE device_leases
          SET renewed_at = ${NOW},
              expires_at = ${NOW} + ($3::double precision * interval '1 millisecond')
        WHERE id = $1 AND fencing_token = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}
        RETURNING ${LEASE_COLUMNS}`,
      leaseId,
      fencingToken,
      ttlMs,
    );
    if (!rows[0]) throw new LeaseNotHeldError(leaseId, fencingToken);
    return rows[0];
  }

  /**
   * Give the device back. Returns false when this exact lease was already ended (safe to
   * retry); throws LeaseNotHeldError when the token does not match the lease.
   *
   * An ownership lease's device then goes through cleanup (ADR-0013) unless `cleanup` is false,
   * which is only for a lease whose holder never received it (a failed or abandoned grant).
   */
  async release(
    leaseId: string,
    fencingToken: bigint,
    reason = 'released',
    options: { cleanup?: boolean } = {},
  ): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const ended = await tx.$queryRawUnsafe<{ deviceId: string; kind: LeaseKind }[]>(
        `UPDATE device_leases
            SET state = 'RELEASED', released_at = ${NOW}, release_reason = $3
          WHERE id = $1 AND fencing_token = $2 AND state = 'ACTIVE'
          RETURNING device_id AS "deviceId", kind`,
        leaseId,
        fencingToken,
        reason,
      );
      if (ended[0]) {
        await this.freeDeviceTx(tx, ended[0].deviceId, ended[0].kind, {
          cause: ended[0].kind === RESERVATION ? 'reservation.released' : 'lease.released',
          ref: leaseId,
          reason,
          cleanup: options.cleanup ?? true,
        });
        return true;
      }
      const known = await tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM device_leases WHERE id = $1 AND fencing_token = $2`,
        leaseId,
        fencingToken,
      );
      if (!known[0]) throw new LeaseNotHeldError(leaseId, fencingToken);
      return false;
    }, TX_OPTIONS);
  }

  /** True while `fencingToken` is the live owner of the device. The check Nodes rely on. */
  async isCurrent(deviceId: string, fencingToken: bigint): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM device_leases
        WHERE device_id = $1 AND fencing_token = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}`,
      deviceId,
      fencingToken,
    );
    return rows.length > 0;
  }

  async getActiveLease(deviceId: string, kind: LeaseKind = OWNERSHIP): Promise<Lease | null> {
    const rows = await this.db.$queryRawUnsafe<Lease[]>(
      `SELECT ${LEASE_COLUMNS} FROM device_leases
        WHERE device_id = $1 AND kind = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}`,
      deviceId,
      kind,
    );
    return rows[0] ?? null;
  }

  /** Every live lease of a kind in an organisation, with its device, soonest to expire first. */
  async listActive(orgId: string, kind: LeaseKind, udid?: string): Promise<AcquireResult[]> {
    const rows = await this.db.$queryRawUnsafe<(Lease & { device: LeasedDevice })[]>(
      `SELECT ${leaseColumns('l.')}, ${DEVICE_JSON} AS device
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.kind = $1 AND l.state = 'ACTIVE' AND l.expires_at > ${NOW}
          AND ($2::text IS NULL OR d.udid = $2) AND l.organization_id = $3
        ORDER BY l.expires_at ASC`,
      kind,
      udid ?? null,
      orgId,
    );
    return rows.map(({ device, ...lease }) => ({ lease, device }));
  }

  /** Replace the note on a lease the caller holds. */
  async annotate(leaseId: string, fencingToken: bigint, note: string | null): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE device_leases SET note = $3
        WHERE id = $1 AND fencing_token = $2 AND state = 'ACTIVE'`,
      leaseId,
      fencingToken,
      note,
    );
  }

  /**
   * The live lease an owner holds in an organisation, with its device. Survives Hub restarts:
   * read from the DB.
   */
  async findActiveByOwner(orgId: string, owner: LeaseOwner): Promise<AcquireResult | null> {
    const rows = await this.db.$queryRawUnsafe<(Lease & { device: LeasedDevice })[]>(
      `SELECT ${leaseColumns('l.')}, ${DEVICE_JSON} AS device
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.owner_type = $1 AND l.owner_id = $2 AND l.kind = $3
          AND l.state = 'ACTIVE' AND l.expires_at > ${NOW} AND l.organization_id = $4
        ORDER BY l.fencing_token DESC
        LIMIT 1`,
      owner.type,
      owner.id,
      OWNERSHIP,
      orgId,
    );
    if (!rows[0]) return null;
    const { device, ...lease } = rows[0];
    return { lease, device };
  }

  /** End every overdue lease and free its device. Returns how many were expired. */
  async expireDue(): Promise<number> {
    return this.db.$transaction((tx) => this.expireDueTx(tx), TX_OPTIONS);
  }

  /**
   * End every active lease on a Node's devices that belongs to an organisation other than
   * `orgId`, inside the caller's transaction, freeing each device through the state machine.
   * Used when a Node (and so its devices) moves organisation: a lease must never belong to a
   * different organisation than its device. Returns how many ended.
   */
  async endOutsideOrgTx(
    tx: LeaseTx,
    nodeId: string,
    orgId: string,
    reason = 'organization_changed',
  ): Promise<number> {
    const ended = await tx.$queryRawUnsafe<{ id: string; deviceId: string; kind: LeaseKind }[]>(
      `WITH foreign_leases AS (
         SELECT l.id FROM device_leases l JOIN "Device" d ON d.id = l.device_id
          WHERE d.node_id = $1 AND l.state = 'ACTIVE' AND l.organization_id <> $2
            FOR UPDATE OF l)
       UPDATE device_leases l
          SET state = 'RELEASED', released_at = ${NOW}, release_reason = $3
         FROM foreign_leases f
        WHERE l.id = f.id
        RETURNING l.id, l.device_id AS "deviceId", l.kind`,
      nodeId,
      orgId,
      reason,
    );
    for (const lease of ended) {
      await this.freeDeviceTx(tx, lease.deviceId, lease.kind, {
        cause: lease.kind === RESERVATION ? 'reservation.ended' : 'lease.ended',
        ref: lease.id,
        reason,
      });
      log.warn(`${lease.kind} lease ${lease.id} on device ${lease.deviceId} ended: ${reason}`);
    }
    return ended.length;
  }

  private async expireDueTx(tx: LeaseTx): Promise<number> {
    // SKIP LOCKED lets several Hub processes sweep at once without waiting on each other.
    const expired = await tx.$queryRawUnsafe<{ id: string; deviceId: string; kind: LeaseKind }[]>(
      `WITH due AS (
         SELECT id FROM device_leases
          WHERE state = 'ACTIVE' AND expires_at <= ${NOW}
            FOR UPDATE SKIP LOCKED)
       UPDATE device_leases l
          SET state = 'EXPIRED', released_at = ${NOW}, release_reason = 'expired'
         FROM due
        WHERE l.id = due.id
        RETURNING l.id, l.device_id AS "deviceId", l.kind`,
    );
    for (const lease of expired) {
      await this.freeDeviceTx(tx, lease.deviceId, lease.kind, {
        cause: lease.kind === RESERVATION ? 'reservation.expired' : 'lease.expired',
        // Nobody asked: the lease ran out on the database clock.
        actor: { type: 'system', id: 'hub' },
        ref: lease.id,
        reason: 'expired',
      });
      log.warn(`${lease.kind} lease ${lease.id} on device ${lease.deviceId} expired`);
    }
    return expired.length;
  }

  /**
   * Update a device's lifecycle state after one of its leases ended.
   *
   * An ended ownership lease on a device whose Node runs `device.cleanup` starts a cleanup round
   * (ADR-0013): `cleanup_id` is stamped and the device stays in CLEANUP until
   * DeviceCleanupService has the Node's answer, which waits for the device to be connected if it
   * was unplugged meanwhile. A Node that does not run cleanup gets the device back at once.
   */
  private async freeDeviceTx(
    tx: LeaseTx,
    deviceId: string,
    kind: LeaseKind,
    why: Omit<DeviceCause, 'event'> & { cleanup?: boolean },
  ): Promise<void> {
    const { cleanup = true, ...cause } = why;
    const rows = await tx.$queryRawUnsafe<
      { lifecycleState: string; udid: string; nodeCleans: boolean | null }[]
    >(
      `SELECT d.lifecycle_state AS "lifecycleState", d.udid,
              (SELECT '${CLEANUP_COMMAND}' = ANY(n.supported_commands)
                 FROM nodes n WHERE n.id = d.node_id) AS "nodeCleans"
         FROM "Device" d WHERE d.id = $1 FOR UPDATE OF d`,
      deviceId,
    );
    const before = rows[0]?.lifecycleState as DeviceState | undefined;
    if (!before) return;
    let state = before;
    let wipe = false;

    if (kind === RESERVATION) {
      // A reservation that ends while its owner's session is running changes nothing yet:
      // the session keeps the device, which then returns to the pool when the session ends.
      if (state !== DeviceState.RESERVED) return;
      state = transition(state, DeviceEvent.RELEASE);
    } else {
      wipe = cleanup && rows[0].nodeCleans === true;
      if (cleanup && !wipe) {
        log.warn(
          `Device ${rows[0].udid}: its Node does not run device.cleanup; returned without cleanup`,
        );
      }
      // A device in any other state (an operator took it meanwhile) keeps it.
      if (state !== DeviceState.RESERVED && canTransition(state, DeviceEvent.RELEASE)) {
        state = transition(state, DeviceEvent.RELEASE);
        if (!wipe) state = await stateAfterCleanupTx(tx, deviceId, state);
      } else if (wipe && canTransition(state, DeviceEvent.CLEANUP_REQUIRED)) {
        // Never AVAILABLE with a round open: nothing would ever finish it.
        state = transition(state, DeviceEvent.CLEANUP_REQUIRED);
      }
    }
    let event: string = DeviceEvent.RELEASE;
    if (state === DeviceState.AVAILABLE && kind === OWNERSHIP) {
      event = `${DeviceEvent.RELEASE}+${DeviceEvent.CLEANUP_SUCCEEDED}`;
    } else if (state === DeviceState.RESERVED && kind === OWNERSHIP) {
      event = `${DeviceEvent.RELEASE}+${DeviceEvent.CLEANUP_SUCCEEDED}+${DeviceEvent.RESERVE}`;
    }
    await deviceCauseTx(tx, {
      ...cause,
      event,
      // Said in the history, as in the log: this device went back without being wiped.
      reason:
        kind === OWNERSHIP && cleanup && !wipe
          ? `${cause.reason ?? 'released'}; Node does not run cleanup`
          : cause.reason,
    });
    await tx.$queryRawUnsafe(
      `UPDATE "Device"
          SET lifecycle_state = $2,
              cleanup_id = CASE WHEN $3::boolean THEN gen_random_uuid()::text ELSE cleanup_id END,
              cleanup_attempts = CASE WHEN $3::boolean THEN 0 ELSE cleanup_attempts END,
              cleanup_not_before = CASE WHEN $3::boolean THEN NULL ELSE cleanup_not_before END,
              "updatedAt" = ${NOW}
        WHERE id = $1`,
      deviceId,
      state,
      wipe,
    );
  }

  startSweep(intervalMs = 5_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.expireDue().catch((err) => log.error(`Lease sweep failed: ${err}`));
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stopSweep(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
