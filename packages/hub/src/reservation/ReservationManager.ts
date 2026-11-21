// packages/hub/src/reservation/ReservationManager.ts
import { createLogger } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import type { AcquireResult, LeaseService } from '../lease/LeaseService';

const log = createLogger('ReservationManager');

const DURATION_OPTIONS: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '8h': 8 * 60 * 60 * 1000,
};

const DEFAULT_SWEEP_INTERVAL_MS = 60_000; // 1 minute

/** Reservations are made in the default organisation until callers pass their own. */
const ORG = DEFAULT_ORG_ID;

export interface Reservation {
  udid: string;
  host: string;
  name: string | null;
  platform: string | null;
  reservedBy: string;
  /** Epoch milliseconds. */
  reservedUntil: number;
  reservationReason: string | null;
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
    /** Prisma client, used only to tell "unknown device" from "device in use". */
    private readonly prisma: any,
    private readonly sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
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
   * Reserve a device, or extend the reservation when the same owner already holds it.
   * Throws with "not found", "already reserved" or "busy" in the message otherwise.
   */
  async reserve(
    udid: string,
    reservedBy: string,
    duration: string | number,
    reason?: string,
  ): Promise<Reservation> {
    const ttlMs = this.parseDuration(duration);

    const [existing] = await this.leases.listActive(ORG, 'RESERVATION', udid);
    if (existing) {
      if (existing.lease.ownerId !== reservedBy) throw alreadyReserved(udid, existing);
      const lease = await this.leases.renew(existing.lease.id, existing.lease.fencingToken, ttlMs);
      if (reason !== undefined) {
        await this.leases.annotate(lease.id, lease.fencingToken, reason);
        lease.note = reason;
      }
      return toReservation({ lease, device: existing.device });
    }

    const reserved = await this.leases.reserve({
      organizationId: ORG,
      udid,
      reservedBy,
      ttlMs,
      note: reason,
    });
    if (reserved) return toReservation(reserved);

    // Not reservable: say why.
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);
    const [winner] = await this.leases.listActive(ORG, 'RESERVATION', udid);
    if (winner) throw alreadyReserved(udid, winner);
    throw new Error(
      `Device ${udid} is busy (${String(device.lifecycleState).toLowerCase()}). Cannot reserve.`,
    );
  }

  async release(udid: string): Promise<void> {
    const [existing] = await this.leases.listActive(ORG, 'RESERVATION', udid);
    if (!existing) {
      const device = await this.prisma.device.findFirst({ where: { udid } });
      if (!device) throw new Error(`Device not found: ${udid}`);
      throw new Error(`Device ${udid} is not reserved`);
    }
    await this.leases.release(
      existing.lease.id,
      existing.lease.fencingToken,
      'reservation_released',
    );
  }

  async listReservations(): Promise<Reservation[]> {
    return (await this.leases.listActive(ORG, 'RESERVATION')).map(toReservation);
  }

  /** End every lease past its TTL. Returns how many ended. */
  async sweepExpired(): Promise<number> {
    return this.leases.expireDue();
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
  };
}
