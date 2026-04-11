// packages/hub/src/reservation/ReservationManager.ts
import { createLogger } from '@xenon/core';
const log = createLogger('ReservationManager');

const DURATION_OPTIONS: Record<string, number> = {
  '1h':  60 * 60 * 1000,
  '2h':  2 * 60 * 60 * 1000,
  '4h':  4 * 60 * 60 * 1000,
  '8h':  8 * 60 * 60 * 1000,
};

const DEFAULT_SWEEP_INTERVAL_MS = 60_000; // 1 minute

export class ReservationManager {
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private prisma: any,
    private sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
  ) {}

  /**
   * Start the periodic sweep that auto-expires reservations past their TTL.
   */
  startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(async () => {
      try {
        const count = await this.sweepExpired();
        if (count > 0) {
          log.info(`Reservation sweep: released ${count} expired reservation(s)`);
        }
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

  async reserve(
    udid: string,
    reservedBy: string,
    duration: string | number,
    reason?: string,
  ): Promise<any> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) {
      throw new Error(`Device not found: ${udid}`);
    }

    // Check if reserved by someone else (and not expired)
    if (device.reservedBy && device.reservedBy !== reservedBy) {
      if (device.reservedUntil && device.reservedUntil > Date.now()) {
        throw new Error(
          `Device ${udid} is already reserved by ${device.reservedBy} until ${new Date(device.reservedUntil).toISOString()}`,
        );
      }
    }

    // Check if device is busy with a session
    if (device.busy && device.session_id) {
      throw new Error(`Device ${udid} is busy with session ${device.session_id}. Cannot reserve.`);
    }

    const durationMs = this.parseDuration(duration);
    const reservedUntil = Date.now() + durationMs;

    return this.prisma.device.update({
      where: { id: device.id },
      data: {
        reservedBy,
        reservedUntil,
        reservationReason: reason ?? null,
      },
    });
  }

  async release(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) {
      throw new Error(`Device not found: ${udid}`);
    }
    if (!device.reservedBy) {
      throw new Error(`Device ${udid} is not reserved`);
    }

    await this.prisma.device.update({
      where: { id: device.id },
      data: {
        reservedBy: null,
        reservedUntil: null,
        reservationReason: null,
      },
    });
  }

  async listReservations(): Promise<any[]> {
    return this.prisma.device.findMany({
      where: {
        reservedBy: { not: null },
        reservedUntil: { gt: Date.now() },
      },
    });
  }

  /**
   * Sweep expired reservations. Returns count of released devices.
   */
  async sweepExpired(): Promise<number> {
    const result = await this.prisma.device.updateMany({
      where: {
        reservedBy: { not: null },
        reservedUntil: { lt: Date.now() },
      },
      data: {
        reservedBy: null,
        reservedUntil: null,
        reservationReason: null,
      },
    });
    return result.count;
  }

  parseDuration(duration: string | number): number {
    if (typeof duration === 'number') return duration;
    const ms = DURATION_OPTIONS[duration];
    if (!ms) {
      throw new Error(
        `Invalid duration "${duration}". Use: ${Object.keys(DURATION_OPTIONS).join(', ')} or a number in milliseconds`,
      );
    }
    return ms;
  }
}
