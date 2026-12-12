import { DeviceState } from '@xenon-device-management/core';
import { audited, type AuditSink } from '../audit/AuditService';
import { can, type Principal } from '../auth/principal';
import { DeviceSetService } from '../device/DeviceSetService';
import { PoolAccessError, SelectorError } from '../device/selection';
import { SDK_LEASE_OWNER } from '../lease/LeaseService';
import { nodeTakesWork } from '../node-gateway/nodeAvailability';
import { chargedTeam, poolAllows, teamAmbiguous, teamDevicesInUse } from '../teams/access';
import type { TeamVisibility } from '../teams/TeamVisibility';

/**
 * Bookings of a named device for a future slot (XEN-132, the reservation calendar). This service
 * makes, reads and cancels them; the sweep (BookingSweeper) turns a due one into a reservation.
 * A booking is never a lease: nothing here changes who owns a device.
 */
export type BookingState = 'scheduled' | 'delayed' | 'active' | 'ended' | 'missed' | 'cancelled';

export interface Booking {
  id: string;
  deviceId: string;
  udid: string;
  host: string;
  deviceName: string | null;
  platform: string | null;
  ownerType: string;
  ownerId: string;
  /** The booker's name; null when they are no longer in the organisation. */
  ownerName: string | null;
  teamId: string | null;
  /** Epoch milliseconds. */
  startsAt: number;
  endsAt: number;
  state: BookingState;
  delayReason: string | null;
  note: string | null;
  /** The RESERVATION lease while the booking is active. */
  leaseId: string | null;
}

export class BookingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BookingError';
  }
}

/**
 * A slot that reaches into another booking's window. Back to back is refused when the quiet
 * window is set, which surprises people, so the message says why; whose booking it is too, since
 * the caller's own is not "someone's".
 */
function overlapsBooking(bookingId: string, own: boolean, quietMs: number): BookingError {
  const quietMinutes = Math.round(quietMs / 60_000);
  const what = own ? 'you have booked that device then' : 'the slot overlaps another booking';
  const why =
    quietMinutes > 0
      ? `; a slot must start at least ${quietMinutes} minutes after the previous booking ends`
      : '';
  return new BookingError(409, 'overlaps_booking', `${what}${why}`, {
    bookingId,
    own,
    quietMinutes,
  });
}

export interface BookingServiceOptions {
  db: any;
  visibility: TeamVisibility;
  audit?: AuditSink;
  /** How long before a slot the device is held for its booker (`XENON_BOOKING_QUIET_MINUTES`). */
  quietMs: number;
  /**
   * Ends the reservation lease an active booking holds, by its id, with the usual release rule,
   * audit and cleanup (ReservationManager). Injected so this service never ends a lease itself.
   */
  releaseLease: (orgId: string, leaseId: string, actor: Principal) => Promise<void>;
}

const MIN = 60_000;
const MIN_SLOT_MS = 15 * MIN;
const MAX_SLOT_MS = 8 * 60 * MIN;
const MAX_AHEAD_MS = 14 * 24 * 60 * MIN;
/** How far in the past a start may be: a client's clock, or a slot picked a moment ago. */
const START_GRACE_MS = MIN;
const MAX_UPCOMING = 10;
const NOTE_MAX = 200;
const LIST_RANGE_MAX_MS = 31 * 24 * 60 * MIN;
const TEAM_REF_MAX = 256;

const OPEN_STATES = `('scheduled', 'delayed', 'active')`;
const CANCELLABLE: BookingState[] = ['scheduled', 'delayed', 'active'];

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;
/** SQL: epoch milliseconds (a placeholder) as a stored UTC timestamp. */
const at = (ms: string) => `(to_timestamp(${ms}::double precision / 1000) AT TIME ZONE 'utc')`;
/** SQL: a millisecond count (a placeholder or literal) as an interval. */
const ms = (n: string) => `(${n}::double precision * interval '1 millisecond')`;

const TX_OPTIONS = { maxWait: 10_000, timeout: 10_000 };

/** A booking with its device and the booker's name, by one join every read shares. */
export const BOOKING_SELECT = `
  SELECT b.id, b.device_id AS "deviceId", d.udid, d.host, d.name AS "deviceName", d.platform,
         b.owner_type AS "ownerType", b.owner_id AS "ownerId",
         COALESCE(u.name, sa.name) AS "ownerName", b.team_id AS "teamId",
         b.starts_at AS "startsAt", b.ends_at AS "endsAt", b.state,
         b.delay_reason AS "delayReason", b.note, b.lease_id AS "leaseId"
    FROM device_bookings b
    JOIN "Device" d ON d.id = b.device_id
    LEFT JOIN users u
           ON b.owner_type = 'user' AND u.id = b.owner_id
          AND EXISTS (SELECT 1 FROM memberships m
                       WHERE m.user_id = u.id AND m.organization_id = b.organization_id)
    LEFT JOIN service_accounts sa
           ON b.owner_type = 'service_account' AND sa.id = b.owner_id
          AND sa.organization_id = b.organization_id`;

export function toBooking(row: any): Booking {
  return {
    id: row.id,
    deviceId: row.deviceId,
    udid: row.udid,
    host: row.host,
    deviceName: row.deviceName ?? null,
    platform: row.platform ?? null,
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    ownerName: row.ownerName ?? null,
    teamId: row.teamId ?? null,
    startsAt: new Date(row.startsAt).getTime(),
    endsAt: new Date(row.endsAt).getTime(),
    state: row.state,
    delayReason: row.delayReason ?? null,
    note: row.note ?? null,
    leaseId: row.leaseId ?? null,
  };
}

const bad = (message: string) => new BookingError(400, 'bad_request', message);
const notFound = (what = 'booking') => new BookingError(404, 'not_found', `${what} not found`);
const notAllowed = (message: string) => new BookingError(403, 'not_allowed', message);

function epochMs(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw bad(`${name} must be a time in epoch milliseconds`);
  }
  return value;
}

/** Append what happened to a booking (live events read these rows, in id order). */
export async function recordEvent(
  tx: any,
  booking: { id: string; organizationId: string },
  kind: string,
  reason: string | null = null,
): Promise<void> {
  await tx.$executeRawUnsafe(
    `INSERT INTO device_booking_events (organization_id, booking_id, kind, reason, at)
     VALUES ($1, $2, $3, $4, ${NOW})`,
    booking.organizationId,
    booking.id,
    kind,
    reason,
  );
}

export interface NextBooking {
  id: string;
  startsAt: number;
  endsAt: number;
  bookedBy: string;
}

/** A free function so the device list needs no BookingService (and no lease releaser). */
export async function nextBookings(
  db: any,
  orgId: string,
  deviceIds: string[],
  withinMs: number,
): Promise<Map<string, NextBooking>> {
  const next = new Map<string, NextBooking>();
  if (!deviceIds.length) return next;
  const rows = await db.$queryRawUnsafe(
    `SELECT DISTINCT ON (x."deviceId") x.* FROM (${BOOKING_SELECT}
        WHERE b.organization_id = $1 AND b.device_id = ANY($2::text[])
          AND b.state IN ('scheduled', 'delayed')
          AND b.ends_at > ${NOW} AND b.starts_at < ${NOW} + ${ms('$3')}) x
      ORDER BY x."deviceId", x."startsAt", x.id`,
    orgId,
    deviceIds,
    withinMs,
  );
  for (const row of rows.map(toBooking)) {
    next.set(row.deviceId, {
      id: row.id,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      bookedBy: row.ownerName ?? row.ownerId,
    });
  }
  return next;
}

export class BookingService {
  private readonly db: any;
  private readonly visibility: TeamVisibility;
  private readonly audit?: AuditSink;
  private readonly quietMs: number;
  private readonly releaseLease: BookingServiceOptions['releaseLease'];

  constructor(o: BookingServiceOptions) {
    this.db = o.db;
    this.visibility = o.visibility;
    this.audit = o.audit;
    this.quietMs = o.quietMs;
    this.releaseLease = o.releaseLease;
  }

  /**
   * Book a device of the caller's organisation for `[startsAt, endsAt)`, owned by the caller.
   * Every refusal is a BookingError (400, 403, 404 or 409 with the spec's code). A team at its
   * device limit is not refused: `warnings` says `team_limit`, and the grant at the slot's start
   * enforces it.
   */
  async create(
    p: Principal,
    input: {
      deviceId: unknown;
      startsAt: unknown;
      endsAt: unknown;
      note?: unknown;
      team?: unknown;
    },
  ): Promise<{ booking: Booking; warnings: string[] }> {
    const target = typeof input.deviceId === 'string' ? input.deviceId.slice(0, 200) : '';
    return audited(
      this.audit,
      { orgId: p.orgId, action: 'booking.create', target: { type: 'device', id: target } },
      () => this.book(p, input),
      ({ booking }) => ({
        detail: {
          bookingId: booking.id,
          udid: booking.udid,
          startsAt: new Date(booking.startsAt).toISOString(),
          endsAt: new Date(booking.endsAt).toISOString(),
          team: booking.teamId,
          note: booking.note,
        },
      }),
    );
  }

  private async book(
    p: Principal,
    input: {
      deviceId: unknown;
      startsAt: unknown;
      endsAt: unknown;
      note?: unknown;
      team?: unknown;
    },
  ): Promise<{ booking: Booking; warnings: string[] }> {
    // A booking needs an actor to belong to; the bootstrap key is nobody in particular.
    if (p.actor.type === 'bootstrap') throw notAllowed('the bootstrap key cannot book a device');
    if (!can(p, 'reservations:own')) throw notAllowed('booking needs permission reservations:own');

    if (
      typeof input.deviceId !== 'string' ||
      input.deviceId === '' ||
      input.deviceId.length > 200
    ) {
      throw bad('deviceId must be a device id');
    }
    const deviceId = input.deviceId;
    const startsAt = epochMs(input.startsAt, 'startsAt');
    const endsAt = epochMs(input.endsAt, 'endsAt');
    if (endsAt <= startsAt) throw bad('endsAt must be after startsAt');
    if (endsAt - startsAt < MIN_SLOT_MS) throw bad('a booking lasts at least 15 minutes');
    if (endsAt - startsAt > MAX_SLOT_MS) throw bad('a booking lasts at most 8 hours');
    let note: string | null = null;
    if (input.note !== undefined && input.note !== null && input.note !== '') {
      if (typeof input.note !== 'string' || input.note.length > NOTE_MAX) {
        throw bad(`note must be a string of at most ${NOTE_MAX} characters`);
      }
      note = input.note;
    }
    if (
      input.team !== undefined &&
      (typeof input.team !== 'string' || input.team === '' || input.team.length > TEAM_REF_MAX)
    ) {
      throw bad('team must be a team id or name');
    }

    // The team, exactly as a reservation resolves it: named (and the caller in it), else the key's.
    let teamId: string | null = p.teamId ?? null;
    if (input.team !== undefined) {
      try {
        const checked = await new DeviceSetService(this.db).check(
          p.orgId,
          p.actor,
          { team: input.team as string },
          p.teamId ?? null,
        );
        teamId = checked.teamId ?? teamId;
      } catch (err) {
        if (err instanceof PoolAccessError) throw notAllowed(err.message);
        if (err instanceof SelectorError) throw bad(err.message);
        throw err;
      }
    }

    const device = await this.db.device.findFirst({
      where: { id: deviceId, organizationId: p.orgId },
      select: { id: true, udid: true },
    });
    if (!device || (await this.visibility.deviceHidden(p, device.udid))) throw notFound('device');
    // Seeing a device is not being on its pool (ADR-0020): an admin is refused here too.
    const [pool] = await this.db.$queryRawUnsafe(
      `SELECT p.name, ${poolAllows('p.id', '$3', '$4', '$5')} AS allowed
         FROM device_pool_devices pd JOIN device_pools p ON p.id = pd.pool_id
        WHERE pd.organization_id = $1 AND pd.udid = $2`,
      p.orgId,
      device.udid,
      p.actor.type,
      p.actor.id,
      teamId,
    );
    if (pool && !pool.allowed) {
      throw notAllowed(
        `device ${device.udid} is in pool ${pool.name}, which you are not a member of`,
      );
    }
    // A grant that would need a team named (ADR-0046) would refuse the slot at its start, every
    // time: refuse the booking now instead of accepting one that can never start.
    if (pool && teamId === null) {
      const [ambiguous] = await this.db.$queryRawUnsafe(
        `SELECT ${teamAmbiguous('pd.pool_id', '$3', '$4', 'NULL')} AS required
           FROM device_pool_devices pd
          WHERE pd.organization_id = $1 AND pd.udid = $2`,
        p.orgId,
        device.udid,
        p.actor.type,
        p.actor.id,
      );
      if (ambiguous?.required) {
        throw bad(
          'several of your teams could be charged for this device and one has a device limit; name one with team',
        );
      }
    }

    const id: string = await this.db.$transaction(async (tx: any) => {
      // One owner's bookings are counted one at a time, so two at once cannot pass the cap.
      await tx.$queryRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext('xenon.booking-owner'), hashtext($1))::text`,
        `${p.orgId}:${p.actor.type}:${p.actor.id}`,
      );
      // Every check below runs under the device row's lock: two bookings of one device take turns.
      const [locked] = await tx.$queryRawUnsafe(
        `SELECT id, (extract(epoch from now()) * 1000)::float8 AS now
           FROM "Device" WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        deviceId,
        p.orgId,
      );
      if (!locked) throw notFound('device');
      const now: number = locked.now;
      if (endsAt <= now) throw bad('endsAt is in the past');
      // The length limits are of the slot people get: a start already gone would count time no
      // one can use.
      if (startsAt < now - START_GRACE_MS) throw bad('startsAt is in the past');
      if (startsAt > now + MAX_AHEAD_MS) throw bad('a booking starts at most 14 days ahead');

      // Windows overlap: [startsAt − quiet, endsAt) against each open booking's own.
      const [overlap] = await tx.$queryRawUnsafe(
        `SELECT b.id, b.starts_at AS "startsAt",
                (b.owner_type = $5 AND b.owner_id = $6) AS own
           FROM device_bookings b
          WHERE b.device_id = $1 AND b.state IN ${OPEN_STATES}
            AND b.starts_at - ${ms('$4')} < ${at('$3')}
            AND b.ends_at > ${at('$2')} - ${ms('$4')}
          ORDER BY b.starts_at LIMIT 1`,
        deviceId,
        startsAt,
        endsAt,
        this.quietMs,
        p.actor.type,
        p.actor.id,
      );
      if (overlap) throw overlapsBooking(overlap.id, overlap.own === true, this.quietMs);

      // A hold whose end is known reaches into the window: say so now rather than let the slot
      // start late. An SDK lease by its own end, not its heartbeat-bounded row, and the caller's
      // own too: the sweep can extend the booker's plain reservation, never an SDK lease.
      const [hold] = await tx.$queryRawUnsafe(
        `SELECT h.until FROM (
           SELECT l.expires_at AS until FROM device_leases l
            WHERE l.device_id = $1 AND l.kind = 'RESERVATION' AND l.state = 'ACTIVE'
              AND l.expires_at > ${NOW}
              AND l.owner_type = 'reservation' AND l.owner_id <> $3
           UNION ALL
           SELECT s.ends_at FROM device_leases l JOIN sdk_leases s ON s.id = l.owner_id
            WHERE l.device_id = $1 AND l.kind = 'RESERVATION' AND l.state = 'ACTIVE'
              AND l.expires_at > ${NOW}
              AND l.owner_type = '${SDK_LEASE_OWNER}' AND s.state = 'GRANTED'
              AND s.ends_at IS NOT NULL
         ) h
         WHERE h.until > ${at('$2')} - ${ms('$4')}
         ORDER BY h.until DESC LIMIT 1`,
        deviceId,
        startsAt,
        p.actor.id,
        this.quietMs,
      );
      if (hold) {
        const until = new Date(hold.until).toISOString();
        throw new BookingError(
          409,
          'booked',
          `the device is held until ${until}, past the slot's quiet window`,
          {
            until,
          },
        );
      }

      // The window is already open: the device must be grantable to the booker right now.
      if (startsAt - this.quietMs <= now) {
        const [free] = await tx.$queryRawUnsafe(
          `SELECT (d.connection_state = 'CONNECTED' AND d.cleanup_id IS NULL
                    AND ${nodeTakesWork('d')} AND (
                    (d.lifecycle_state = $2
                      AND NOT EXISTS (SELECT 1 FROM device_leases l
                                       WHERE l.device_id = d.id AND l.state = 'ACTIVE'))
                    OR (d.lifecycle_state = $3
                      AND EXISTS (SELECT 1 FROM device_leases l
                                   WHERE l.device_id = d.id AND l.kind = 'RESERVATION'
                                     AND l.state = 'ACTIVE' AND l.expires_at > ${NOW}
                                     AND l.owner_type = 'reservation' AND l.owner_id = $4))))
                  AS ok
             FROM "Device" d WHERE d.id = $1`,
          deviceId,
          DeviceState.AVAILABLE,
          DeviceState.RESERVED,
          p.actor.id,
        );
        if (!free?.ok) {
          throw new BookingError(409, 'busy', 'the device is busy and the slot starts too soon');
        }
      }

      const [{ n }] = await tx.$queryRawUnsafe(
        `SELECT count(*)::int AS n FROM device_bookings
          WHERE organization_id = $1 AND owner_type = $2 AND owner_id = $3
            AND state IN ${OPEN_STATES} AND ends_at > ${NOW}`,
        p.orgId,
        p.actor.type,
        p.actor.id,
      );
      if (n >= MAX_UPCOMING) {
        throw new BookingError(
          409,
          'too_many_bookings',
          `you already have ${MAX_UPCOMING} upcoming bookings`,
        );
      }

      const [row] = await tx.$queryRawUnsafe(
        `INSERT INTO device_bookings (id, organization_id, device_id, owner_type, owner_id, team_id,
                                      starts_at, ends_at, state, note, created_at, updated_at)
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, ${at('$6')}, ${at('$7')},
                 'scheduled', $8, ${NOW}, ${NOW})
         RETURNING id`,
        p.orgId,
        deviceId,
        p.actor.type,
        p.actor.id,
        teamId,
        startsAt,
        endsAt,
        note,
      );
      await recordEvent(tx, { id: row.id, organizationId: p.orgId }, 'created');
      return row.id;
    }, TX_OPTIONS);

    const booking = await this.read(p.orgId, id);
    const warnings = (await this.teamAtLimit(p, deviceId, teamId)) ? ['team_limit'] : [];
    return { booking: booking!, warnings };
  }

  /**
   * The team a grant of the device to the caller would be charged to (ADR-0046) holds as many
   * devices as its limit allows, not counting this device. Only a warning: by the slot's start
   * it may have room.
   */
  private async teamAtLimit(
    p: Principal,
    deviceId: string,
    teamId: string | null,
  ): Promise<boolean> {
    const [row] = await this.db.$queryRawUnsafe(
      `SELECT t.max_devices AS "limit", ${teamDevicesInUse('t.id')} AS "inUse"
         FROM (SELECT ${chargedTeam('pd.pool_id', '$3', '$4', '$5')} AS team_id
                 FROM "Device" d
                 LEFT JOIN device_pool_devices pd
                        ON pd.organization_id = d.organization_id AND pd.udid = d.udid
                WHERE d.id = $1 AND d.organization_id = $2) c
         JOIN teams t ON t.id = c.team_id
        WHERE t.max_devices IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM device_leases x
                           WHERE x.device_id = $1 AND x.team_id = t.id
                             AND x.state = 'ACTIVE' AND x.expires_at > ${NOW})`,
      deviceId,
      p.orgId,
      p.actor.type,
      p.actor.id,
      teamId,
    );
    return !!row && row.inUse >= row.limit;
  }

  /**
   * Bookings overlapping `[from, to)` (at most 31 days), oldest start first, of devices the caller
   * may see; the caller's own are always listed. Every state is listed, cancelled ones included.
   */
  async list(
    p: Principal,
    q: { from: number; to: number; deviceId?: string; mine?: boolean },
  ): Promise<Booking[]> {
    if (!can(p, 'devices:read')) throw notAllowed('reading bookings needs permission devices:read');
    if (!Number.isFinite(q.from) || !Number.isFinite(q.to)) {
      throw bad('from and to must be times in epoch milliseconds');
    }
    if (q.to <= q.from) throw bad('to must be after from');
    if (q.to - q.from > LIST_RANGE_MAX_MS) throw bad('the range is at most 31 days');
    const hidden = await this.visibility.hiddenDeviceIds(p);
    const rows = await this.db.$queryRawUnsafe(
      `${BOOKING_SELECT}
        WHERE b.organization_id = $1
          AND b.starts_at < ${at('$3')} AND b.ends_at > ${at('$2')}
          AND ($4::text IS NULL OR b.device_id = $4)
          AND (NOT $5::boolean OR (b.owner_type = $6 AND b.owner_id = $7))
          AND (NOT (b.device_id = ANY($8::text[])) OR (b.owner_type = $6 AND b.owner_id = $7))
        ORDER BY b.starts_at, b.id`,
      p.orgId,
      q.from,
      q.to,
      q.deviceId ?? null,
      q.mine === true,
      p.actor.type,
      p.actor.id,
      hidden,
    );
    return rows.map(toBooking);
  }

  /** One booking; 404 for another organisation's, or one on a device hidden from the caller. */
  async get(p: Principal, id: string): Promise<Booking> {
    if (!can(p, 'devices:read')) throw notAllowed('reading bookings needs permission devices:read');
    return this.visible(p, id);
  }

  private async visible(p: Principal, id: string): Promise<Booking> {
    const booking = await this.read(p.orgId, id);
    if (!booking) throw notFound();
    const own = booking.ownerType === p.actor.type && booking.ownerId === p.actor.id;
    if (!own && (await this.visibility.deviceHidden(p, booking.udid))) throw notFound();
    return booking;
  }

  /**
   * Cancel a booking: its booker, or anyone with `devices:maintain` (the release rule of
   * reservations). An active one also gives back its reservation, by lease id.
   */
  async cancel(p: Principal, id: string): Promise<Booking> {
    return audited(
      this.audit,
      {
        orgId: p.orgId,
        action: 'booking.cancel',
        target: { type: 'booking', id: id.slice(0, 200) },
      },
      () => this.cancelHeld(p, id),
      (b) => ({ detail: { owner: b.ownerId, udid: b.udid } }),
    );
  }

  private async cancelHeld(p: Principal, id: string): Promise<Booking> {
    // What is released is decided from a read, so the change below only lands on that same read:
    // a booking the sweep started meanwhile is read again and its new lease released too.
    let released = false;
    for (let attempt = 1; ; attempt++) {
      const booking = await this.visible(p, id);
      // The sweep saw the lease we just released go and ended the booking first: that end was
      // caused by this cancel, so answer the booking as it now is rather than a spurious 409.
      if (released && (booking.state === 'ended' || booking.state === 'cancelled')) return booking;
      const own = booking.ownerType === p.actor.type && booking.ownerId === p.actor.id;
      if (!(own && can(p, 'reservations:own')) && !can(p, 'devices:maintain')) {
        throw notAllowed('cancelling another person’s booking needs permission devices:maintain');
      }
      if (!CANCELLABLE.includes(booking.state)) {
        throw new BookingError(409, 'bad_state', `the booking is already ${booking.state}`);
      }
      // Only the slot's own reservation goes back: one the booker already held that outlives the
      // slot (the sweep reused it) was theirs before the booking and stays theirs after it.
      if (booking.state === 'active' && booking.leaseId && (await this.endsWithSlot(booking))) {
        await this.releaseLease(p.orgId, booking.leaseId, p);
        released = true;
      }
      const cancelled: boolean = await this.db.$transaction(async (tx: any) => {
        const changed = await tx.$queryRawUnsafe(
          `UPDATE device_bookings SET state = 'cancelled', updated_at = ${NOW}
            WHERE id = $1 AND organization_id = $2
              AND state = $3 AND lease_id IS NOT DISTINCT FROM $4
            RETURNING id`,
          id,
          p.orgId,
          booking.state,
          booking.leaseId,
        );
        if (!changed.length) return false;
        await recordEvent(tx, { id, organizationId: p.orgId }, 'cancelled');
        return true;
      }, TX_OPTIONS);
      if (cancelled) return (await this.read(p.orgId, id))!;
      if (attempt >= 2) {
        throw new BookingError(
          409,
          'bad_state',
          'the booking changed while it was being cancelled',
        );
      }
    }
  }

  /** The booking's reservation ends with its slot (it was granted or extended for it). */
  private async endsWithSlot(booking: Booking): Promise<boolean> {
    const [row] = await this.db.$queryRawUnsafe(
      `SELECT (l.expires_at <= b.ends_at + interval '5 seconds') AS ok
         FROM device_leases l JOIN device_bookings b ON b.id = $2
        WHERE l.id = $1`,
      booking.leaseId,
      booking.id,
    );
    return row?.ok !== false;
  }

  /**
   * For each device, its first open booking that has not ended and starts within `withinMs`;
   * `bookedBy` is the booker's name, else their id. For the device list's "Booked 14:00".
   */
  async nextBookings(
    orgId: string,
    deviceIds: string[],
    withinMs: number,
  ): Promise<Map<string, NextBooking>> {
    return nextBookings(this.db, orgId, deviceIds, withinMs);
  }

  private async read(orgId: string, id: string): Promise<Booking | null> {
    const [row] = await this.db.$queryRawUnsafe(
      `${BOOKING_SELECT} WHERE b.id = $1 AND b.organization_id = $2`,
      id,
      orgId,
    );
    return row ? toBooking(row) : null;
  }
}
