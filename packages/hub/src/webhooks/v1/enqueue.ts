import type { WebhookEvent } from './events';

/**
 * Queue an event for the organisation's webhooks inside the caller's transaction (ADR-0028), so
 * it is sent exactly when the change it reports commits. `xenon_webhook_enqueue` returns at once
 * when nothing subscribes and never raises: a failed enqueue loses the event, not the change.
 * Returns how many deliveries were queued.
 */
export async function enqueueWebhook(
  tx: any,
  organizationId: string,
  event: WebhookEvent,
  payload: Record<string, unknown>,
): Promise<number> {
  const rows: { queued: number }[] = await tx.$queryRaw`
    SELECT xenon_webhook_enqueue(${organizationId}, ${event}, ${JSON.stringify(payload)}::jsonb)
      AS queued`;
  return Number(rows[0]?.queued ?? 0);
}

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : '');

/** A session's row as the session events read it. */
export interface SessionRowForEvent {
  id: string;
  name: string | null;
  status: string;
  failureReason: string | null;
  startTime: Date;
  endTime: Date | null;
  deviceUdid: string;
  deviceName: string | null;
  devicePlatform: string | null;
  deviceVersion: string | null;
  buildName: string | null;
  tags: string[];
}

/**
 * `session_started`, `session_stopped` and `session_failed` payloads: the plugin's names first,
 * a value not known is empty text.
 */
export function sessionEventPayload(
  row: SessionRowForEvent,
  ended: boolean,
): Record<string, unknown> {
  const base = {
    sessionId: row.id,
    sessionName: row.name ?? '',
    udid: row.deviceUdid,
    deviceName: row.deviceName ?? '',
    platform: (row.devicePlatform ?? '').toLowerCase(),
    osVersion: row.deviceVersion ?? '',
    startTime: iso(row.startTime),
    buildName: row.buildName ?? '',
    tags: row.tags,
  };
  if (!ended) return base;
  return {
    ...base,
    status: row.status,
    failureReason: row.status === 'failed' ? (row.failureReason ?? '') : '',
    endTime: iso(row.endTime),
    durationMs: row.endTime ? Math.max(0, row.endTime.getTime() - row.startTime.getTime()) : '',
  };
}
