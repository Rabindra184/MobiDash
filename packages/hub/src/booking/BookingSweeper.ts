/**
 * Turns due bookings (XEN-132) into reservations, and works out the ones that wait, are missed or
 * have ended. Runs on every Hub.
 *
 * Due bookings are picked with `FOR UPDATE SKIP LOCKED` in a short transaction of their own, then
 * each is worked on without holding its row: LeaseService opens its own transactions, and a
 * booking row held across them would wait on our own lock. Instead every change of a booking is
 * a conditional UPDATE on the state it is leaving, and what tells people about it (the event row,
 * the webhook, the audit record) follows only when that UPDATE changed a row. Two sweeps on one
 * booking are then harmless: the loser's grant is rolled back from inside it (`LostRace`), and its
 * other changes match no row.
 */
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { SYSTEM_ACTOR } from '../audit/context';
import { TeamRequiredError } from '../device/selection';
import {
  BookedError,
  LeaseNotHeldError,
  TeamQuotaError,
  type LeaseService,
} from '../lease/LeaseService';
import { poolAllows } from '../teams/access';
import { enqueueWebhook } from '../webhooks/v1/enqueue';
import type { WebhookEvent } from '../webhooks/v1/events';
import { BOOKING_SELECT, recordEvent, toBooking, type Booking } from './BookingService';

const log = createLogger('BookingSweeper');

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;
const OPEN = `('scheduled', 'delayed')`;
const BATCH = 50;
/** Batches per run: a run ends after this many, and the next run carries on. */
const MAX_BATCHES = 20;
const TX_OPTIONS = { maxWait: 10_000, timeout: 10_000 };
/**
 * Taken off a new reservation's length. The length is worked out before `reserve` reads the
 * clock again, so without this a reservation would end a few milliseconds after the slot and
 * reach into the quiet window of a booking that starts right after it (refused as booked).
 */
const END_SLACK_MS = 1_000;

export type DelayReason =
  | 'in_use'
  | 'offline'
  | 'draining'
  | 'maintenance'
  | 'quarantined'
  | 'team_limit'
  | 'not_allowed';

export interface SweepCounts {
  started: number;
  delayed: number;
  missed: number;
  ended: number;
}

type Outcome = 'started' | 'delayed' | 'missed' | null;

/** Another sweep started this booking first: undo this grant. */
class LostRace extends Error {}

interface Claimed {
  id: string;
  organizationId: string;
}

/** A booking as the sweep reads it: its public shape, the database's view of its end, its team. */
interface Due extends Booking {
  organizationId: string;
  over: boolean;
  /** Milliseconds from the database's now to `ends_at`. */
  leftMs: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The webhook payload of a booking (BOOKING_FIELDS); a value not known is empty text. */
function payload(b: Booking, state: string, reason: string | null): Record<string, unknown> {
  return {
    bookingId: b.id,
    udid: b.udid,
    deviceName: b.deviceName ?? '',
    platform: (b.platform ?? '').toLowerCase(),
    bookedBy: b.ownerName ?? b.ownerId,
    startsAt: iso(b.startsAt),
    endsAt: iso(b.endsAt),
    state,
    reason: reason ?? '',
  };
}

export class BookingSweeper {
  private readonly db: any;
  private readonly leases: LeaseService;
  private readonly audit: AuditSink | undefined;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SweepCounts> | null = null;

  constructor(o: { db: any; leases: LeaseService; audit?: AuditSink; intervalMs?: number }) {
    this.db = o.db;
    this.leases = o.leases;
    this.audit = o.audit;
    this.intervalMs = o.intervalMs ?? 30_000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.sweepOnce().catch((err) => log.error(`Booking sweep failed: ${err?.message}`));
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One run; a call while one is running joins it. */
  sweepOnce(): Promise<SweepCounts> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<SweepCounts> {
    const counts: SweepCounts = { started: 0, delayed: 0, missed: 0, ended: 0 };
    // Bookings already worked on in this run. A delayed booking stays due until its end, so
    // without this a batch full of them (a Node offline with its booked phones) would keep every
    // later booking from starting.
    const seen: string[] = [];
    for (let i = 0; i < MAX_BATCHES; i++) {
      const batch = await this.claim(seen);
      for (const claimed of batch) {
        seen.push(claimed.id);
        try {
          const outcome = await this.handle(claimed);
          if (outcome) counts[outcome]++;
        } catch (err: any) {
          // One booking's failure leaves it for the next sweep, not the rest of the batch.
          log.warn(`booking ${claimed.id} not swept: ${err?.message ?? err}`);
        }
      }
      if (batch.length < BATCH) break;
    }
    counts.ended = await this.endGone();
    if (counts.started || counts.delayed || counts.missed || counts.ended) {
      log.info(
        `Bookings: ${counts.started} started, ${counts.delayed} delayed, ` +
          `${counts.missed} missed, ${counts.ended} ended`,
      );
    }
    return counts;
  }

  /** Due open bookings, earliest first; another Hub picking at the same moment gets others. */
  private claim(skip: string[]): Promise<Claimed[]> {
    return this.db.$transaction(
      (tx: any) =>
        tx.$queryRawUnsafe(
          `SELECT id, organization_id AS "organizationId" FROM device_bookings
            WHERE state IN ${OPEN} AND starts_at <= ${NOW} AND id <> ALL($1::text[])
            ORDER BY starts_at, id
            LIMIT ${BATCH}
              FOR UPDATE SKIP LOCKED`,
          skip,
        ),
      TX_OPTIONS,
    );
  }

  private async read(claimed: Claimed): Promise<Due | null> {
    const [row] = await this.db.$queryRawUnsafe(
      `SELECT x.*, (x."endsAt" <= ${NOW}) AS over,
              (extract(epoch FROM (x."endsAt" - ${NOW})) * 1000)::float8 AS "leftMs"
         FROM (${BOOKING_SELECT} WHERE b.id = $1 AND b.organization_id = $2) x`,
      claimed.id,
      claimed.organizationId,
    );
    if (!row) return null;
    return {
      ...toBooking(row),
      organizationId: claimed.organizationId,
      over: row.over,
      leftMs: Number(row.leftMs),
    };
  }

  private async handle(claimed: Claimed): Promise<Outcome> {
    const b = await this.read(claimed);
    if (!b || (b.state !== 'scheduled' && b.state !== 'delayed')) return null;
    if (b.over) return (await this.miss(b)) ? 'missed' : null;
    // LeaseService checks pools, not membership: without this a device outside any pool would be
    // reserved for up to 8 hours in the name of someone who has left or been disabled.
    if (!(await this.ownerEligible(b))) return (await this.refuseOwner(b)) ? 'missed' : null;
    if (await this.extendOwn(b)) return 'started';
    return this.reserve(b);
  }

  /**
   * Whether the booker may still act in the booking's organisation: the rule API keys follow
   * (ApiKeyService.resolveOwner): an active user with a membership there, or a service account
   * of it that is not disabled.
   */
  private async ownerEligible(b: Due): Promise<boolean> {
    const [row] = await this.db.$queryRawUnsafe(
      `SELECT CASE $1::text
                WHEN 'user' THEN EXISTS (
                  SELECT 1 FROM users u JOIN memberships m ON m.user_id = u.id
                   WHERE u.id = $2 AND u.status = 'active' AND m.organization_id = $3)
                WHEN 'service_account' THEN EXISTS (
                  SELECT 1 FROM service_accounts sa
                   WHERE sa.id = $2 AND sa.organization_id = $3 AND sa.disabled_at IS NULL)
                ELSE false
              END AS eligible`,
      b.ownerType,
      b.ownerId,
      b.organizationId,
    );
    return row?.eligible === true;
  }

  /** The booker has left or been disabled: the booking is missed, never started for them. */
  private async refuseOwner(b: Due): Promise<boolean> {
    const reason: DelayReason = 'not_allowed';
    const changed: boolean = await this.db.$transaction(async (tx: any) => {
      const rows = await tx.$queryRawUnsafe(
        `UPDATE device_bookings SET state = 'missed', delay_reason = $2, updated_at = ${NOW}
          WHERE id = $1 AND state IN ${OPEN}
          RETURNING id`,
        b.id,
        reason,
      );
      if (!rows.length) return false;
      await recordEvent(tx, b, 'missed', reason);
      await this.notify(tx, b, 'booking_missed', 'missed', reason);
      return true;
    }, TX_OPTIONS);
    if (changed) await this.record(b, 'booking.miss', { reason });
    return changed;
  }

  /** A booking that reaches its end without starting is missed, with the last reason it waited. */
  private async miss(b: Due): Promise<boolean> {
    const reason: string | null | false = await this.db.$transaction(async (tx: any) => {
      const [changed] = await tx.$queryRawUnsafe(
        `UPDATE device_bookings SET state = 'missed', updated_at = ${NOW}
          WHERE id = $1 AND state IN ${OPEN} AND ends_at <= ${NOW}
          RETURNING delay_reason AS "delayReason"`,
        b.id,
      );
      if (!changed) return false;
      const why: string | null = changed.delayReason ?? null;
      await recordEvent(tx, b, 'missed', why);
      await this.notify(tx, b, 'booking_missed', 'missed', why);
      return why;
    }, TX_OPTIONS);
    if (reason === false) return false;
    await this.record(b, 'booking.miss', { reason: reason ?? '' });
    return true;
  }

  /**
   * The booker already holds a reservation of the device: that one is the slot's, extended to the
   * slot's end if it ends sooner, never shortened. False when there is none to use.
   */
  private async extendOwn(b: Due): Promise<boolean> {
    const [own] = await this.db.$queryRawUnsafe(
      `SELECT l.id, l.fencing_token AS "fencingToken", (l.expires_at >= b.ends_at) AS covers,
              (extract(epoch FROM (GREATEST(l.expires_at, b.ends_at) - ${NOW})) * 1000)::float8
                AS "ttlMs"
         FROM device_leases l JOIN device_bookings b ON b.id = $1
        WHERE l.device_id = b.device_id AND l.organization_id = b.organization_id
          AND l.kind = 'RESERVATION' AND l.owner_type = 'reservation' AND l.owner_id = b.owner_id
          AND l.state = 'ACTIVE' AND l.expires_at > ${NOW}
        ORDER BY l.expires_at DESC LIMIT 1`,
      b.id,
    );
    if (!own) return false;
    if (!own.covers) {
      try {
        await this.leases.renew(own.id, own.fencingToken, Number(own.ttlMs));
      } catch (err) {
        // It ran out just now: reserve afresh instead.
        if (err instanceof LeaseNotHeldError) return false;
        throw err;
      }
    }
    const started: boolean = await this.db.$transaction(async (tx: any) => {
      const changed = await tx.$queryRawUnsafe(
        `UPDATE device_bookings SET state = 'active', lease_id = $2, delay_reason = NULL,
                updated_at = ${NOW}
          WHERE id = $1 AND state IN ${OPEN}
            AND EXISTS (SELECT 1 FROM device_leases
                         WHERE id = $2 AND state = 'ACTIVE' AND expires_at > ${NOW})
          RETURNING id`,
        b.id,
        own.id,
      );
      if (!changed.length) return false;
      await recordEvent(tx, b, 'started');
      await this.notify(tx, b, 'booking_started', 'active', null);
      return true;
    }, TX_OPTIONS);
    if (started) {
      await this.record(b, 'booking.start', { leaseId: own.id, extended: !own.covers });
    }
    return started;
  }

  /** Reserve the device for the booker until the slot's end, or say why it has to wait. */
  private async reserve(b: Due): Promise<Outcome> {
    const ttlMs = Math.floor(b.leftMs - END_SLACK_MS);
    // Less than the slack left: too late to be worth starting; the next sweep marks it missed.
    if (ttlMs <= 0) return null;
    let reason: DelayReason;
    try {
      const reserved = await this.leases.reserve({
        organizationId: b.organizationId,
        deviceId: b.deviceId,
        reservedBy: b.ownerId,
        reservedByType: b.ownerType,
        team: b.teamId,
        ttlMs,
        // Also the reason of the device's `reservation.created` history row.
        note: b.note ? `booking ${b.id}: ${b.note}` : `booking ${b.id}`,
        ignoreBookingId: b.id,
        onReserved: async (tx: any, granted) => {
          const changed = await tx.$queryRawUnsafe(
            `UPDATE device_bookings SET state = 'active', lease_id = $2, delay_reason = NULL,
                    updated_at = ${NOW}
              WHERE id = $1 AND state IN ${OPEN}
              RETURNING id`,
            b.id,
            granted.lease.id,
          );
          if (!changed.length) throw new LostRace();
          await recordEvent(tx, b, 'started');
          await this.notify(tx, b, 'booking_started', 'active', null);
        },
      });
      if (reserved) {
        await this.record(b, 'booking.start', { leaseId: reserved.lease.id, extended: false });
        return 'started';
      }
      reason = await this.refusal(b);
    } catch (err) {
      if (err instanceof LostRace) return null;
      if (err instanceof TeamQuotaError) reason = 'team_limit';
      // The booker is in several teams the pool admits and one has a limit: it cannot be granted
      // to them as booked, like a pool that no longer admits them.
      else if (err instanceof TeamRequiredError) reason = 'not_allowed';
      // Free but for someone else's quiet window: the device is spoken for.
      else if (err instanceof BookedError) reason = 'in_use';
      else throw err;
    }
    return (await this.delay(b, reason)) ? 'delayed' : null;
  }

  /** Why a device the grant refused is not the booker's now, read from the device. */
  private async refusal(b: Due): Promise<DelayReason> {
    const [d] = await this.db.$queryRawUnsafe(
      `SELECT d.connection_state AS "connectionState", d.lifecycle_state AS "lifecycleState",
              EXISTS (SELECT 1 FROM device_pool_devices pd
                       WHERE pd.organization_id = d.organization_id AND pd.udid = d.udid
                         AND NOT ${poolAllows('pd.pool_id', '$2', '$3', '$4')}) AS refused,
              EXISTS (SELECT 1 FROM nodes n WHERE n.id = d.node_id
                       AND n.drained_at IS NOT NULL AND n.revoked_at IS NULL) AS draining
         FROM "Device" d WHERE d.id = $1`,
      b.deviceId,
      b.ownerType,
      b.ownerId,
      b.teamId,
    );
    if (!d) return 'in_use';
    if (d.refused) return 'not_allowed';
    if (d.draining) return 'draining';
    if (d.connectionState !== 'CONNECTED') return 'offline';
    if (d.lifecycleState === 'MAINTENANCE') return 'maintenance';
    if (d.lifecycleState === 'QUARANTINED') return 'quarantined';
    return 'in_use';
  }

  /** Mark the booking delayed; told only when it was not already delayed for this reason. */
  private async delay(b: Due, reason: DelayReason): Promise<boolean> {
    const changed: boolean = await this.db.$transaction(async (tx: any) => {
      const rows = await tx.$queryRawUnsafe(
        `UPDATE device_bookings SET state = 'delayed', delay_reason = $2, updated_at = ${NOW}
          WHERE id = $1 AND state IN ${OPEN}
            AND (state <> 'delayed' OR delay_reason IS DISTINCT FROM $2)
          RETURNING id`,
        b.id,
        reason,
      );
      if (!rows.length) return false;
      await recordEvent(tx, b, 'delayed', reason);
      await this.notify(tx, b, 'booking_delayed', 'delayed', reason);
      return true;
    }, TX_OPTIONS);
    if (changed) await this.record(b, 'booking.delay', { reason });
    return changed;
  }

  /**
   * Active bookings whose reservation is no longer live (released, expired, ended elsewhere), or
   * whose slot is over, have ended: a reservation the booker held before the slot may outlive it.
   * LeaseService knows nothing of bookings, so this is where it is noticed.
   */
  private async endGone(): Promise<number> {
    const ended: {
      id: string;
      organizationId: string;
      ownerId: string;
      leaseId: string | null;
      udid: string | null;
    }[] = await this.db.$transaction(async (tx: any) => {
      const rows = await tx.$queryRawUnsafe(
        `UPDATE device_bookings b SET state = 'ended', updated_at = ${NOW}
          WHERE b.state = 'active' AND b.id IN (
                  SELECT x.id FROM device_bookings x
                   WHERE x.state = 'active'
                     AND (x.ends_at <= ${NOW}
                          OR NOT EXISTS (SELECT 1 FROM device_leases l
                                          WHERE l.id = x.lease_id AND l.state = 'ACTIVE'
                                            AND l.expires_at > ${NOW}))
                   ORDER BY x.starts_at, x.id
                   LIMIT ${BATCH}
                     FOR UPDATE SKIP LOCKED)
          RETURNING b.id, b.organization_id AS "organizationId", b.owner_id AS "ownerId",
                    b.lease_id AS "leaseId",
                    (SELECT d.udid FROM "Device" d WHERE d.id = b.device_id) AS udid`,
      );
      for (const r of rows) await recordEvent(tx, r, 'ended');
      return rows;
    }, TX_OPTIONS);
    for (const r of ended) {
      await this.audit?.record({
        orgId: r.organizationId,
        action: 'booking.end',
        actor: SYSTEM_ACTOR,
        target: { type: 'booking', id: r.id },
        detail: { owner: r.ownerId, udid: r.udid ?? '', leaseId: r.leaseId ?? '' },
      });
    }
    return ended.length;
  }

  private notify(
    tx: any,
    b: Due,
    event: WebhookEvent,
    state: string,
    reason: string | null,
  ): Promise<number> {
    return enqueueWebhook(tx, b.organizationId, event, payload(b, state, reason));
  }

  /** After the change committed: the sweep's doing, not any request's. */
  private async record(
    b: Due,
    action: 'booking.start' | 'booking.delay' | 'booking.miss',
    detail: Record<string, string | boolean>,
  ): Promise<void> {
    await this.audit?.record({
      orgId: b.organizationId,
      action,
      actor: SYSTEM_ACTOR,
      target: { type: 'booking', id: b.id },
      detail: { owner: b.ownerId, udid: b.udid, ...detail },
    });
  }
}
