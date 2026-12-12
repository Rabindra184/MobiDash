// packages/hub/src/reservation/ReservationManager.ts
import { createLogger } from '@xenon-device-management/core';
import { poolAllows, poolHasTeam } from '../teams/access';
import { BookedError, type AcquireResult, type LeaseService } from '../lease/LeaseService';
import { DeviceSetService } from '../device/DeviceSetService';

import { audited, type AuditSink } from '../audit/AuditService';
import { can, type Principal } from '../auth/principal';

const log = createLogger('ReservationManager');

const DURATION_OPTIONS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '8h': 8 * 60 * 60 * 1000,
};

const DEFAULT_SWEEP_INTERVAL_MS = 60_000; // 1 minute

export interface Reservation {
  udid: string;
  host: string;
  name: string | null;
  platform: string | null;
  reservedBy: string;
  /** Epoch milliseconds. */
  reservedUntil: number;
  reservationReason: string | null;
  /** The device's OS version, as the Node reported it. */
  version: string | null;
  /** When the reservation began (epoch milliseconds); an extension does not change it. */
  reservedAt: number;
  /**
   * The holder's name: a user's name, a service account's name, or "Bootstrap key". Null when the
   * owner is a free-text name (`ci-bot`) or is no longer in the organisation; `reservedBy` still
   * says who it is.
   */
  reservedByName: string | null;
}

/**
 * Device reservations, stored as RESERVATION leases (docs/adr/0004). A reserved device is held
 * out of the general pool; only sessions that name the reservation owner can use it, and it
 * returns to RESERVED between those sessions until the reservation is released or runs out.
 */
export class ReservationManager {
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly leases: LeaseService,
    /** Prisma client: tells "unknown device" from "device in use", and checks a named team. */
    private readonly prisma: any,
    private readonly sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
    /** Where reservations and releases, refused ones included, are audited. */
    private readonly audit?: AuditSink,
  ) {}

  /** Start the periodic sweep that ends reservations past their TTL. */
  startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(async () => {
      try {
        const count = await this.sweepExpired();
        if (count > 0) log.info(`Reservation sweep: ended ${count} expired lease(s)`);
      } catch (err: any) {
        log.error(`Reservation sweep error: ${err.message}`);
      }
    }, this.sweepIntervalMs);
    // Allow Node.js to exit even if timer is active
    this.sweepTimer.unref();
  }

  stopSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Reserve a device of `orgId`, or extend the reservation when the same owner already holds it.
   * Throws with "not found" (also for another organisation's device), "already reserved" or
   * "busy" in the message otherwise.
   */
  async reserve(
    orgId: string,
    udid: string,
    owner: string,
    duration: string | number,
    reason?: string,
    /** The owner's actor type: a pooled device is reserved only for a member (ADR-0020). */
    ownerType?: string,
    /** A key limited to one team: only it counts on a team pool (ADR-0038). */
    team?: string | null,
    /**
     * The team the caller names (`team` in the body), by id or name: only it counts, and it is
     * the team the device is charged to (ADR-0046). Checked like `xenon:team`: the caller must be
     * in it, and a key limited to a team may name only that one.
     */
    requestedTeam?: string,
  ): Promise<Reservation> {
    if (requestedTeam !== undefined && ownerType) {
      const checked = await new DeviceSetService(this.prisma).check(
        orgId,
        { type: ownerType, id: owner },
        { team: requestedTeam },
        team,
      );
      team = checked.teamId ?? team;
    }
    let extended = false;
    return audited(
      this.audit,
      {
        orgId,
        action: 'reservation.create',
        target: { type: 'device', id: udid },
        detail: { owner, duration: String(duration).slice(0, 40), note: reason ?? null },
      },
      async () => {
        const r = await this.reserveOrExtend(orgId, udid, owner, duration, reason, ownerType, team);
        extended = r.extended;
        return r.reservation;
      },
      (r) => ({
        action: extended ? 'reservation.extend' : 'reservation.create',
        detail: {
          owner,
          note: reason ?? null,
          until: new Date(r.reservedUntil).toISOString(),
        },
      }),
    );
  }

  private async reserveOrExtend(
    orgId: string,
    udid: string,
    owner: string,
    duration: string | number,
    reason?: string,
    ownerType?: string,
    team?: string | null,
  ): Promise<{ reservation: Reservation; extended: boolean }> {
    const ttlMs = this.parseDuration(duration);

    const [existing] = await this.leases.listActive(orgId, 'RESERVATION', udid, 'reservation');
    if (existing) {
      if (existing.lease.ownerId !== owner) throw alreadyReserved(udid, existing);
      // Reserved before the device was pooled, or by someone since taken off the pool: it runs
      // out, it is not extended (ADR-0020).
      await this.assertOnPool(orgId, udid, owner, ownerType, team);
      // Its end is known, so it may not be carried into someone else's booked slot (XEN-132).
      const blocked = await this.leases.bookingBlocks(orgId, existing.device.id, ttlMs, {
        type: ownerType ?? '',
        id: owner,
      });
      if (blocked) throw booked(udid, blocked);
      const lease = await this.leases.renew(existing.lease.id, existing.lease.fencingToken, ttlMs);
      if (reason !== undefined) {
        await this.leases.annotate(lease.id, lease.fencingToken, reason);
        lease.note = reason;
      }
      return { reservation: toReservation({ lease, device: existing.device }), extended: true };
    }

    const reserved = await this.leases
      .reserve({
        organizationId: orgId,
        udid,
        reservedBy: owner,
        ...(ownerType !== undefined && { reservedByType: ownerType }),
        ...(team && { team }),
        ttlMs,
        note: reason,
      })
      .catch((err) => {
        if (err instanceof BookedError) throw booked(udid, err.startsAt);
        throw err;
      });
    if (reserved) return { reservation: toReservation(reserved), extended: false };

    // Not reservable: say why.
    const device = await this.findInOrg(orgId, udid);
    if (!device) throw new Error(`Device not found: ${udid}`);
    await this.assertOnPool(orgId, udid, owner, ownerType, team);
    const [winner] = await this.leases.listActive(orgId, 'RESERVATION', udid, 'reservation');
    if (winner) throw alreadyReserved(udid, winner);
    const held = device.nodeId
      ? await this.prisma.node.findUnique({
          where: { id: device.nodeId },
          select: { drainedAt: true, revokedAt: true },
        })
      : null;
    if (held?.revokedAt) throw new Error(`Device ${udid}'s Node was revoked. Cannot reserve.`);
    if (held?.drainedAt) throw new Error(`Device ${udid}'s Node is draining. Cannot reserve.`);
    if (device.connectionState && device.connectionState !== 'CONNECTED') {
      const word = device.connectionState === 'NOT_READY' ? 'not ready' : 'disconnected';
      throw new Error(`Device ${udid} is ${word}. Cannot reserve.`);
    }
    throw new Error(
      `Device ${udid} is busy (${String(device.lifecycleState).toLowerCase()}). Cannot reserve.`,
    );
  }

  /**
   * End the reservation on a device of `orgId`. `actor` is who asks: releasing a reservation held
   * by anyone else throws ReservationOwnerError unless `mayReleaseOthers` (the caller's
   * `devices:maintain` permission) is set.
   */
  async release(
    orgId: string,
    udid: string,
    actor: string,
    mayReleaseOthers = false,
  ): Promise<void> {
    let owner: string | null = null;
    await audited(
      this.audit,
      { orgId, action: 'reservation.release', target: { type: 'device', id: udid } },
      async () => {
        owner = await this.releaseHeld(orgId, udid, actor, mayReleaseOthers);
      },
      () => ({ detail: { owner } }),
    );
  }

  /**
   * End one RESERVATION lease by its id (an active booking's, XEN-132), not whatever reservation
   * the device holds now. Same rule and audit as `release`; a lease that already ended, or never
   * existed in `orgId`, is done: a cancel and the sweep may both reach for it.
   */
  async releaseLease(orgId: string, leaseId: string, actor: Principal): Promise<void> {
    const [row] = await this.prisma.$queryRawUnsafe(
      `SELECT l.id, l.fencing_token AS "fencingToken", l.owner_id AS "ownerId", d.udid
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.id = $1 AND l.organization_id = $2 AND l.kind = 'RESERVATION'
          AND l.owner_type = 'reservation' AND l.state = 'ACTIVE'`,
      leaseId,
      orgId,
    );
    if (!row) return;
    let owner: string | null = null;
    await audited(
      this.audit,
      { orgId, action: 'reservation.release', target: { type: 'device', id: row.udid } },
      async () => {
        if (row.ownerId !== actor.actor.id && !can(actor, 'devices:maintain')) {
          throw new ReservationOwnerError(
            `Device ${row.udid} is reserved by another user; releasing it needs permission devices:maintain`,
          );
        }
        owner = row.ownerId;
        // release() answers false for a lease that ended since the read: nothing left to do.
        await this.leases.release(row.id, BigInt(row.fencingToken), 'reservation_released');
      },
      () => ({ detail: { owner } }),
    );
  }

  /** Returns the owner of the reservation it ended. */
  private async releaseHeld(
    orgId: string,
    udid: string,
    actor: string,
    mayReleaseOthers: boolean,
  ): Promise<string> {
    const [existing] = await this.leases.listActive(orgId, 'RESERVATION', udid, 'reservation');
    if (!existing) {
      const device = await this.findInOrg(orgId, udid);
      if (!device) throw new Error(`Device not found: ${udid}`);
      throw new Error(`Device ${udid} is not reserved`);
    }
    if (existing.lease.ownerId !== actor && !mayReleaseOthers) {
      throw new ReservationOwnerError(
        `Device ${udid} is reserved by another user; releasing it needs permission devices:maintain`,
      );
    }
    await this.leases.release(
      existing.lease.id,
      existing.lease.fencingToken,
      'reservation_released',
    );
    return existing.lease.ownerId;
  }

  async listReservations(orgId: string): Promise<Reservation[]> {
    const rows = (await this.leases.listActive(orgId, 'RESERVATION', undefined, 'reservation')).map(
      toReservation,
    );
    const names = await this.namesOf(orgId, [...new Set(rows.map((r) => r.reservedBy))]);
    return rows.map((r) => ({ ...r, reservedByName: names.get(r.reservedBy) ?? null }));
  }

  /**
   * The names of reservation owners that are people or service accounts of `orgId`. A failure to
   * look them up never fails the list: the owner's id is shown instead.
   */
  private async namesOf(orgId: string, ids: string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    if (ids.includes('bootstrap')) names.set('bootstrap', 'Bootstrap key');
    if (typeof this.prisma?.$queryRawUnsafe !== 'function') return names;
    try {
      const users: { id: string; name: string }[] = await this.prisma.$queryRawUnsafe(
        `SELECT u.id, u.name FROM users u
           JOIN memberships m ON m.user_id = u.id
          WHERE m.organization_id = $1 AND u.id = ANY($2::text[])`,
        orgId,
        ids,
      );
      const accounts: { id: string; name: string }[] = await this.prisma.$queryRawUnsafe(
        `SELECT id, name FROM service_accounts WHERE organization_id = $1 AND id = ANY($2::text[])`,
        orgId,
        ids,
      );
      for (const r of [...users, ...accounts]) names.set(r.id, r.name);
    } catch (err: any) {
      log.warn(`Could not read the names of reservation owners: ${err.message}`);
    }
    return names;
  }

  /** End every lease past its TTL. Returns how many ended. */
  async sweepExpired(): Promise<number> {
    return this.leases.expireDue();
  }

  /**
   * A pooled device is reserved only for someone its pool lets use it (ADR-0020, ADR-0038). A
   * device of a pool that lists a team, to someone it does not let in, is "not found": it is
   * hidden from them.
   */
  private async assertOnPool(
    orgId: string,
    udid: string,
    owner: string,
    ownerType: string | undefined,
    team?: string | null,
  ): Promise<void> {
    if (!this.prisma.devicePoolDevice) return;
    const [row] = await this.prisma.$queryRawUnsafe(
      `SELECT p.name, ${poolAllows('p.id', '$3', '$4', '$5')} AS allowed, ${poolHasTeam('p.id')} AS hidden
         FROM device_pool_devices pd JOIN device_pools p ON p.id = pd.pool_id
        WHERE pd.organization_id = $1 AND pd.udid = $2`,
      orgId,
      udid,
      ownerType ?? '',
      owner,
      team ?? null,
    );
    if (!row || row.allowed) return;
    if (row.hidden) throw new Error(`Device not found: ${udid}`);
    throw new ReservationOwnerError(
      `device ${udid} is in pool ${row.name}, which you are not a member of`,
    );
  }

  /** Another organisation's udid is "not found", like one that does not exist. */
  private findInOrg(orgId: string, udid: string): Promise<any> {
    return this.prisma.device.findFirst({
      where: { udid, organizationId: orgId },
      orderBy: { updatedAt: 'desc' },
    });
  }

  parseDuration(duration: string | number): number {
    if (typeof duration === 'number') {
      if (!(duration > 0)) throw new Error('Invalid duration: must be a positive number');
      return duration;
    }
    const ms = DURATION_OPTIONS[duration];
    if (!ms) {
      throw new Error(
        `Invalid duration "${duration}". Use: ${Object.keys(DURATION_OPTIONS).join(', ')} or a number in milliseconds`,
      );
    }
    return ms;
  }
}

/** The reservation belongs to someone else than the caller. */
export class ReservationOwnerError extends Error {}

/** A booking starts before the reservation would end; the router answers 409 `booked` (XEN-132). */
export class ReservationBookedError extends Error {
  constructor(
    readonly udid: string,
    readonly startsAt: Date,
  ) {
    super(`Device ${udid} is booked from ${startsAt.toISOString()}. Cannot reserve.`);
    this.name = 'ReservationBookedError';
  }
}

function booked(udid: string, startsAt: Date): Error {
  return new ReservationBookedError(udid, startsAt);
}

function alreadyReserved(udid: string, held: AcquireResult): Error {
  return new Error(
    `Device ${udid} is already reserved by ${held.lease.ownerId} until ${held.lease.expiresAt.toISOString()}`,
  );
}

function toReservation({ lease, device }: AcquireResult): Reservation {
  return {
    udid: device.udid,
    host: device.host,
    name: device.name,
    platform: device.platform,
    reservedBy: lease.ownerId,
    reservedUntil: lease.expiresAt.getTime(),
    reservationReason: lease.note,
    version: device.sdk && device.sdk !== 'unknown' ? device.sdk : null,
    reservedAt: lease.acquiredAt.getTime(),
    reservedByName: null,
  };
}
