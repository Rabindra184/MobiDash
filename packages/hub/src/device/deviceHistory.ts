import type { ConnectionEvent, DeviceEvent } from '@xenon-device-management/core';
import { currentAuditContext, SYSTEM_ACTOR } from '../audit/context';

/**
 * Why a device's state is about to change, for its history (`device_events`, DEV-010).
 *
 * The rows themselves are written by the `device_state_history` trigger on "Device", so a change
 * is recorded even if a writer forgets this; calling it is what makes the row say who and why.
 */
export interface DeviceCause {
  /** What happened, e.g. `inventory`, `lease.acquired`, `lease.expired`, `cleanup.failed`. */
  cause: string;
  /**
   * The lifecycle event applied, when the write changes the lifecycle state; several applied in
   * one write are joined with `+`, e.g. `REGISTER+READY`.
   */
  event?: DeviceEvent | string | null;
  /** The connection event applied, when the write changes the connection state. */
  connectionEvent?: ConnectionEvent | null;
  /** Who. Defaults to the request's actor (audit context), else the Hub itself. */
  actor?: { type: string; id: string };
  /** What the change is about: a lease id, a Node id, a cleanup round. */
  ref?: string | null;
  reason?: string | null;
}

interface CauseTx {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/** The actor of the running request, or the Hub when nobody asked (sweeps, timers). */
export function currentDeviceActor(): { type: string; id: string } {
  const actor = currentAuditContext()?.actor;
  if (!actor || actor.type === 'anonymous') return { type: SYSTEM_ACTOR.type, id: SYSTEM_ACTOR.id };
  return { type: actor.type, id: actor.id };
}

/**
 * Name the cause of the next state writes in this transaction. Transaction-local: it must run
 * inside the same `$transaction` as the write, and it holds until the next call, so call it
 * before every write whose cause differs from the previous one.
 */
export async function deviceCauseTx(tx: CauseTx, cause: DeviceCause): Promise<void> {
  const actor = cause.actor ?? currentDeviceActor();
  const value = JSON.stringify({
    cause: cause.cause,
    event: cause.event ?? null,
    connectionEvent: cause.connectionEvent ?? null,
    actorType: actor.type,
    actorId: actor.id,
    ref: cause.ref ?? null,
    reason: cause.reason ?? null,
  });
  await tx.$queryRawUnsafe(`SELECT set_config('xenon.device_cause', $1, true)`, value);
}

/** One row of a device's history, as the API returns it. */
export interface DeviceHistoryEvent {
  /** Monotonic; pass the last one back as `cursor` for the next (older) page. */
  id: string;
  at: string;
  kind: 'lifecycle' | 'connection';
  from: string | null;
  to: string;
  event: string | null;
  cause: string | null;
  actor: { type: string; id: string } | null;
  ref: string | null;
  reason: string | null;
}

export interface DeviceHistoryPage {
  events: DeviceHistoryEvent[];
  /** Cursor for the next page, or null when this is the last. */
  next: string | null;
}

export const HISTORY_LIMIT_DEFAULT = 100;
export const HISTORY_LIMIT_MAX = 500;

/**
 * Reads `device_events` (DEV-010). Organisation-scoped twice over: the device must belong to
 * `orgId` now, and only rows written while it belonged to `orgId` are returned, so a device moved
 * between organisations never shows the new owner what happened under the old one.
 */
export class DeviceHistoryService {
  constructor(private readonly db: any) {}

  /** Newest first. Null when the device is unknown or another organisation's. */
  async list(
    orgId: string,
    deviceId: string,
    options: { limit?: number; before?: string; kind?: 'lifecycle' | 'connection' } = {},
  ): Promise<DeviceHistoryPage | null> {
    const device = await this.db.device.findFirst({
      where: { id: deviceId, organizationId: orgId },
      select: { id: true },
    });
    if (!device) return null;
    const limit = Math.min(options.limit ?? HISTORY_LIMIT_DEFAULT, HISTORY_LIMIT_MAX);
    const rows: any[] = await this.db.deviceStateEvent.findMany({
      where: {
        deviceId,
        organizationId: orgId,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.before ? { id: { lt: BigInt(options.before) } } : {}),
      },
      orderBy: { id: 'desc' },
      // One more than asked, to know whether there is a next page.
      take: limit + 1,
    });
    const more = rows.length > limit;
    const events = rows.slice(0, limit).map(
      (r): DeviceHistoryEvent => ({
        id: String(r.id),
        at: r.occurredAt.toISOString(),
        kind: r.kind,
        from: r.fromState,
        to: r.toState,
        event: r.event,
        cause: r.cause,
        actor: r.actorType ? { type: r.actorType, id: r.actorId } : null,
        ref: r.ref,
        reason: r.reason,
      }),
    );
    return { events, next: more ? events[events.length - 1].id : null };
  }
}
