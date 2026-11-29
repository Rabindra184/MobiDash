import { randomUUID } from 'crypto';
import {
  DeviceEvent as E,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon/core';

import { audited, type AuditAction, type AuditSink } from '../audit/AuditService';
import { SYSTEM_ACTOR } from '../audit/context';
import { deviceCauseTx } from './deviceHistory';

const log = createLogger('DeviceAdminService');
const NOW = `(now() AT TIME ZONE 'utc')`;
const COLUMNS = `id, udid, lifecycle_state AS state,
                 grant_failures AS "grantFailures", organization_id AS "orgId",
                 cleanup_id AS "cleanupId"`;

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
  grantFailures: number;
  orgId: string;
  /** Set while an earlier session's data has not been wiped (ADR-0013). */
  cleanupId: string | null;
}

/**
 * The device an operator change names: a udid (the legacy routes; the organisation's newest row
 * with it) or one `Device.id` (v1; a udid is unique only per host).
 */
export type DeviceTarget = string | { deviceId: string; udid: string };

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
  /** Where maintenance and quarantine changes, operator and automatic, are audited. */
  audit?: AuditSink;
}

/**
 * Operator and automatic changes to a device's lifecycle state: maintenance and quarantine.
 * Both take a device out of allocation, because only AVAILABLE and RESERVED devices (and only
 * while CONNECTED) are ever leased. The connection state is the Node's to report, never set here. Every change goes through the device state machine in one transaction.
 */
export class DeviceAdminService {
  private readonly quarantineAfterFailures: number;
  private readonly audit?: AuditSink;

  constructor(
    private readonly db: AdminDb,
    options: DeviceAdminOptions = {},
  ) {
    this.quarantineAfterFailures = options.quarantineAfterFailures ?? 3;
    this.audit = options.audit;
  }

  /** Runs an operator change and audits it, refused or not. */
  private audited(
    orgId: string,
    target: DeviceTarget,
    action: AuditAction,
    reason: string | null,
    run: () => Promise<DeviceState>,
  ): Promise<DeviceState> {
    return audited(
      this.audit,
      { orgId, action, target: { type: 'device', id: udidOf(target) }, detail: { note: reason } },
      run,
      (state) => ({ detail: { note: reason, state } }),
    );
  }

  /**
   * Take a device out of service. Refused while it is leased, executing or reserved.
   * Like every operator change here, a udid not in `orgId` is DeviceNotFoundError.
   */
  enterMaintenance(
    orgId: string,
    target: DeviceTarget,
    reason = 'blocked by operator',
  ): Promise<DeviceState> {
    return this.audited(orgId, target, 'device.maintenance_enter', reason, () =>
      this.change(orgId, target, 'enter maintenance', 'device.maintenance_enter', (device) => ({
        state: transition(device.state, E.ENTER_MAINTENANCE),
        event: E.ENTER_MAINTENANCE,
        reason,
        userBlocked: true,
      })),
    );
  }

  /**
   * Put a device back in service: AVAILABLE, or CLEANUP while a wipe is owed. It is only handed
   * out once its Node also reports it connected and ready.
   */
  exitMaintenance(orgId: string, target: DeviceTarget): Promise<DeviceState> {
    return this.audited(orgId, target, 'device.maintenance_exit', null, () =>
      this.change(orgId, target, 'exit maintenance', 'device.maintenance_exit', (device) => ({
        ...recover(device, E.EXIT_MAINTENANCE),
        reason: null,
        userBlocked: false,
      })),
    );
  }

  /** Mark a device as faulty. Refused while it is leased, executing or reserved. */
  quarantine(orgId: string, target: DeviceTarget, reason: string): Promise<DeviceState> {
    return this.audited(orgId, target, 'device.quarantine', reason, () =>
      this.change(orgId, target, 'quarantine', 'device.quarantine', (device) => ({
        state: transition(device.state, E.QUARANTINE),
        event: E.QUARANTINE,
        reason,
      })),
    );
  }

  /** Clear a quarantine and its failure count. */
  unquarantine(orgId: string, target: DeviceTarget): Promise<DeviceState> {
    return this.audited(orgId, target, 'device.unquarantine', null, () =>
      this.change(orgId, target, 'leave quarantine', 'device.unquarantine', (device) => ({
        ...recover(device, E.UNQUARANTINE),
        reason: null,
        grantFailures: 0,
      })),
    );
  }

  /**
   * A grant failed on the device itself (its Node tried to prepare it and could not).
   * Quarantines the device once that has happened `quarantineAfterFailures` times in a row.
   * Returns true when this call quarantined it.
   */
  async recordGrantFailure(deviceId: string, detail: string): Promise<boolean> {
    const done = await this.db.$transaction(async (tx) => {
      const device = await this.lockById(tx, deviceId);
      if (!device) return null;
      const failures = device.grantFailures + 1;
      const quarantine =
        failures >= this.quarantineAfterFailures && canTransition(device.state, E.QUARANTINE);
      const reason = `quarantined after ${failures} failed grants: ${detail}`;
      if (quarantine) {
        await deviceCauseTx(tx, {
          cause: 'grant.failures',
          event: E.QUARANTINE,
          actor: { type: SYSTEM_ACTOR.type, id: SYSTEM_ACTOR.id },
          reason,
        });
      }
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
      return quarantine ? { device, reason } : null;
    });
    if (!done) return false;
    // Nobody asked for this one: the Hub decided after repeated failures.
    await this.audit?.record({
      orgId: done.device.orgId,
      action: 'device.quarantine',
      actor: SYSTEM_ACTOR,
      target: { type: 'device', id: done.device.udid },
      detail: { note: done.reason, automatic: true },
    });
    return true;
  }

  /** A grant succeeded: the device is healthy again as far as allocation is concerned. */
  async recordGrantSuccess(deviceId: string): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE "Device" SET grant_failures = 0 WHERE id = $1 AND grant_failures <> 0`,
      deviceId,
    );
  }

  private async change(
    orgId: string,
    target: DeviceTarget,
    action: string,
    cause: AuditAction,
    next: (device: DeviceRow) => {
      state: DeviceState;
      event: string;
      reason: string | null;
      userBlocked?: boolean;
      grantFailures?: number;
    },
  ): Promise<DeviceState> {
    return this.db.$transaction(async (tx) => {
      const udid = udidOf(target);
      const device =
        typeof target === 'string'
          ? await this.lockInOrg(tx, orgId, target)
          : await this.lockIdInOrg(tx, orgId, target.deviceId);
      if (!device) throw new DeviceNotFoundError(udid);
      let update;
      try {
        update = next(device);
      } catch {
        throw new DeviceStateConflictError(udid, device.state, action);
      }
      // Into CLEANUP from here is always a new round, with a fresh id.
      const round =
        update.state === DeviceState.CLEANUP && device.state !== DeviceState.CLEANUP
          ? randomUUID()
          : null;
      await deviceCauseTx(tx, {
        cause,
        event: update.event,
        ref: round,
        reason: update.reason,
      });
      await tx.$queryRawUnsafe(
        // userBlocked is mirrored for the legacy device queries that still read it.
        `UPDATE "Device"
            SET lifecycle_state = $2,
                state_reason = $3,
                "userBlocked" = COALESCE($4::boolean, "userBlocked"),
                grant_failures = COALESCE($5::int, grant_failures),
                cleanup_id = COALESCE($6::text, cleanup_id),
                cleanup_attempts = CASE WHEN $6::text IS NULL THEN cleanup_attempts ELSE 0 END,
                cleanup_not_before = CASE WHEN $6::text IS NULL THEN cleanup_not_before ELSE NULL END,
                "updatedAt" = ${NOW}
          WHERE id = $1`,
        device.id,
        update.state,
        update.reason,
        update.userBlocked ?? null,
        update.grantFailures ?? null,
        round,
      );
      log.info(`Device ${udid}: ${device.state} -> ${update.state} (${action})`);
      return update.state;
    });
  }

  /** Node-driven changes name the device row itself; no organisation applies. */
  private async lockById(tx: AdminTx, deviceId: string): Promise<DeviceRow | null> {
    const rows = await tx.$queryRawUnsafe<DeviceRow[]>(
      `SELECT ${COLUMNS} FROM "Device" WHERE id = $1 FOR UPDATE`,
      deviceId,
    );
    return rows[0] ?? null;
  }

  private async lockIdInOrg(tx: AdminTx, orgId: string, id: string): Promise<DeviceRow | null> {
    const rows = await tx.$queryRawUnsafe<DeviceRow[]>(
      `SELECT ${COLUMNS} FROM "Device" WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      id,
      orgId,
    );
    return rows[0] ?? null;
  }

  /** A udid is unique per host only: the organisation is part of the lookup, not a later check. */
  private async lockInOrg(tx: AdminTx, orgId: string, udid: string): Promise<DeviceRow | null> {
    const rows = await tx.$queryRawUnsafe<DeviceRow[]>(
      `SELECT ${COLUMNS}
         FROM "Device"
        WHERE udid = $1 AND organization_id = $2
        ORDER BY "updatedAt" DESC
        LIMIT 1
          FOR UPDATE`,
      udid,
      orgId,
    );
    return rows[0] ?? null;
  }
}

const udidOf = (target: DeviceTarget): string =>
  typeof target === 'string' ? target : target.udid;

/**
 * A device coming back into service is AVAILABLE, or CLEANUP while an earlier session's data is
 * not wiped yet. Whether it can be used also depends on its connection, which this does not touch.
 */
function recover(
  device: Pick<DeviceRow, 'state' | 'cleanupId'>,
  event: E.EXIT_MAINTENANCE | E.UNQUARANTINE,
): { state: DeviceState; event: string } {
  const state = transition(device.state, event);
  if (device.cleanupId && canTransition(state, E.CLEANUP_REQUIRED)) {
    return {
      state: transition(state, E.CLEANUP_REQUIRED),
      event: `${event}+${E.CLEANUP_REQUIRED}`,
    };
  }
  return { state, event };
}
