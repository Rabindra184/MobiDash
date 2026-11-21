import {
  DeviceEvent as E,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon/core';

const log = createLogger('DeviceAdminService');
const NOW = `(now() AT TIME ZONE 'utc')`;

interface AdminTx {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

interface AdminDb extends AdminTx {
  $transaction<T>(fn: (tx: AdminTx) => Promise<T>): Promise<T>;
}

interface DeviceRow {
  id: string;
  udid: string;
  state: DeviceState;
  reportedReady: boolean;
  grantFailures: number;
}

export class DeviceNotFoundError extends Error {
  constructor(udid: string) {
    super(`Device not found: ${udid}`);
    this.name = 'DeviceNotFoundError';
  }
}

/** The device is in a state the requested change is not allowed from. */
export class DeviceStateConflictError extends Error {
  constructor(
    readonly udid: string,
    readonly state: DeviceState,
    action: string,
  ) {
    super(`Device ${udid} is ${state.toLowerCase()}; cannot ${action}`);
    this.name = 'DeviceStateConflictError';
  }
}

export interface DeviceAdminOptions {
  /** Failed grants in a row, on the device itself, before it is quarantined. */
  quarantineAfterFailures?: number;
}

/**
 * Operator and automatic changes to a device's lifecycle state: maintenance and quarantine.
 * Both take a device out of allocation, because only AVAILABLE and RESERVED devices are ever
 * leased. Every change goes through the device state machine in one transaction.
 */
export class DeviceAdminService {
  private readonly quarantineAfterFailures: number;

  constructor(
    private readonly db: AdminDb,
    options: DeviceAdminOptions = {},
  ) {
    this.quarantineAfterFailures = options.quarantineAfterFailures ?? 3;
  }

  /** Take a device out of service. Refused while it is leased, executing or reserved. */
  enterMaintenance(udid: string, reason = 'blocked by operator'): Promise<DeviceState> {
    return this.change(udid, 'enter maintenance', (device) => ({
      state: transition(device.state, E.ENTER_MAINTENANCE),
      reason,
      userBlocked: true,
    }));
  }

  /** Put a device back in service. It becomes AVAILABLE only if its Node reports it ready. */
  exitMaintenance(udid: string): Promise<DeviceState> {
    return this.change(udid, 'exit maintenance', (device) => ({
      state: recover(transition(device.state, E.EXIT_MAINTENANCE), device.reportedReady),
      reason: null,
      userBlocked: false,
    }));
  }

  /** Mark a device as faulty. Refused while it is leased, executing or reserved. */
  quarantine(udid: string, reason: string): Promise<DeviceState> {
    return this.change(udid, 'quarantine', (device) => ({
      state: transition(device.state, E.QUARANTINE),
      reason,
    }));
  }

  /** Clear a quarantine and its failure count. */
  unquarantine(udid: string): Promise<DeviceState> {
    return this.change(udid, 'leave quarantine', (device) => ({
      state: recover(transition(device.state, E.UNQUARANTINE), device.reportedReady),
      reason: null,
      grantFailures: 0,
    }));
  }

  /**
   * A grant failed on the device itself (its Node tried to prepare it and could not).
   * Quarantines the device once that has happened `quarantineAfterFailures` times in a row.
   * Returns true when this call quarantined it.
   */
  async recordGrantFailure(deviceId: string, detail: string): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const device = await this.lock(tx, 'id', deviceId);
      if (!device) return false;
      const failures = device.grantFailures + 1;
      const quarantine =
        failures >= this.quarantineAfterFailures && canTransition(device.state, E.QUARANTINE);
      const reason = `quarantined after ${failures} failed grants: ${detail}`;
      await tx.$queryRawUnsafe(
        `UPDATE "Device"
            SET grant_failures = $2,
                lifecycle_state = $3,
                state_reason = COALESCE($4, state_reason),
                "updatedAt" = ${NOW}
          WHERE id = $1`,
        device.id,
        failures,
        quarantine ? transition(device.state, E.QUARANTINE) : device.state,
        quarantine ? reason : null,
      );
      if (quarantine) log.warn(`Device ${device.udid} ${reason}`);
      return quarantine;
    });
  }

  /** A grant succeeded: the device is healthy again as far as allocation is concerned. */
  async recordGrantSuccess(deviceId: string): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE "Device" SET grant_failures = 0 WHERE id = $1 AND grant_failures <> 0`,
      deviceId,
    );
  }

  private async change(
    udid: string,
    action: string,
    next: (device: DeviceRow) => {
      state: DeviceState;
      reason: string | null;
      userBlocked?: boolean;
      grantFailures?: number;
    },
  ): Promise<DeviceState> {
    return this.db.$transaction(async (tx) => {
      const device = await this.lock(tx, 'udid', udid);
      if (!device) throw new DeviceNotFoundError(udid);
      let update;
      try {
        update = next(device);
      } catch {
        throw new DeviceStateConflictError(udid, device.state, action);
      }
      await tx.$queryRawUnsafe(
        // userBlocked is mirrored for the legacy device queries that still read it.
        `UPDATE "Device"
            SET lifecycle_state = $2,
                state_reason = $3,
                "userBlocked" = COALESCE($4::boolean, "userBlocked"),
                grant_failures = COALESCE($5::int, grant_failures),
                "updatedAt" = ${NOW}
          WHERE id = $1`,
        device.id,
        update.state,
        update.reason,
        update.userBlocked ?? null,
        update.grantFailures ?? null,
      );
      log.info(`Device ${udid}: ${device.state} -> ${update.state} (${action})`);
      return update.state;
    });
  }

  private async lock(tx: AdminTx, column: 'id' | 'udid', value: string): Promise<DeviceRow | null> {
    const rows = await tx.$queryRawUnsafe<DeviceRow[]>(
      `SELECT id, udid, lifecycle_state AS state, reported_ready AS "reportedReady",
              grant_failures AS "grantFailures"
         FROM "Device"
        WHERE ${column} = $1
        ORDER BY "updatedAt" DESC
        LIMIT 1
          FOR UPDATE`,
      value,
    );
    return rows[0] ?? null;
  }
}

/** A device coming back into service is usable at once only if its Node sees it ready. */
function recover(state: DeviceState, reportedReady: boolean): DeviceState {
  return reportedReady && canTransition(state, E.READY) ? transition(state, E.READY) : state;
}
