import type { ConnectionEvent, DeviceEvent } from '@xenon/core';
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
