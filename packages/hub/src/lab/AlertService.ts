/**
 * Lab alerts (docs/adr/0033): a Node offline, a device offline, the queue stalled. A sweep opens
 * and resolves incidents in place, one row per organisation, kind and subject, and queues the
 * `lab_alert` webhook in the same transaction, only when the row really changed: several Hubs
 * sweeping at once raise an incident once.
 */
import { randomUUID } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import { enqueueWebhook } from '../webhooks/v1/enqueue';
import { nodeIsUp } from './LabService';

const log = createLogger('LabAlerts');

export const ALERT_SWEEP_MS = 30_000;
/** No sweep this long after the Hub starts: Nodes need it to reconnect. */
export const ALERT_GRACE_MS = 3 * 60_000;
const MAX_MINUTES = 7 * 24 * 60;

export type AlertKind = 'node_offline' | 'device_offline' | 'queue_stalled';

export interface AlertSettings {
  nodeOfflineMinutes: number;
  deviceOfflineMinutes: number;
  queueWaitMinutes: number;
}

export const DEFAULT_SETTINGS: AlertSettings = {
  nodeOfflineMinutes: 5,
  deviceOfflineMinutes: 30,
  queueWaitMinutes: 15,
};

export class AlertSettingsError extends Error {}

interface Condition {
  kind: AlertKind;
  subjectType: 'node' | 'device' | 'queue';
  subjectId: string;
  subjectName: string | null;
  detail: string;
}

const view = (row: any) => ({
  id: row.id,
  kind: row.kind,
  state: row.state,
  subjectType: row.subject_type ?? row.subjectType,
  subjectId: row.subject_id ?? row.subjectId,
  subjectName: row.subject_name ?? row.subjectName ?? null,
  detail: row.detail ?? null,
  openedAt: new Date(row.opened_at ?? row.openedAt).toISOString(),
  resolvedAt:
    (row.resolved_at ?? row.resolvedAt)
      ? new Date(row.resolved_at ?? row.resolvedAt).toISOString()
      : null,
  occurrences: row.occurrences,
});

export class AlertService {
  private timer: NodeJS.Timeout | null = null;
  private readonly startedAt: number;
  private readonly graceMs: number;

  constructor(
    private readonly db: any,
    private readonly audit?: AuditSink,
    options: { graceMs?: number } = {},
  ) {
    this.startedAt = Date.now();
    this.graceMs = options.graceMs ?? ALERT_GRACE_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(
      () => void this.sweep().catch((e) => log.warn(`alert sweep failed: ${(e as Error).message}`)),
      ALERT_SWEEP_MS,
    );
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async settings(orgId: string): Promise<AlertSettings> {
    const row = await this.db.labAlertSettings.findUnique({ where: { organizationId: orgId } });
    return row
      ? {
          nodeOfflineMinutes: row.nodeOfflineMinutes,
          deviceOfflineMinutes: row.deviceOfflineMinutes,
          queueWaitMinutes: row.queueWaitMinutes,
        }
      : { ...DEFAULT_SETTINGS };
  }

  /** Change some thresholds; each a whole number of minutes, 0 to turn that rule off. */
  async updateSettings(
    principal: Principal,
    body: Record<string, unknown>,
  ): Promise<AlertSettings> {
    const changes: Partial<AlertSettings> = {};
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof AlertSettings)[]) {
      if (body[key] === undefined) continue;
      const n = body[key];
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_MINUTES) {
        throw new AlertSettingsError(`${key} must be whole minutes from 0 (off) to ${MAX_MINUTES}`);
      }
      changes[key] = n;
    }
    if (Object.keys(changes).length === 0) {
      throw new AlertSettingsError(
        `send at least one of ${Object.keys(DEFAULT_SETTINGS).join(', ')}`,
      );
    }
    const orgId = principal.orgId;
    return audited(
      this.audit,
      {
        orgId,
        action: 'lab.alert_settings',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        detail: { ...changes },
      },
      async () => {
        const row = await this.db.labAlertSettings.upsert({
          where: { organizationId: orgId },
          create: { organizationId: orgId, ...DEFAULT_SETTINGS, ...changes },
          update: changes,
        });
        return {
          nodeOfflineMinutes: row.nodeOfflineMinutes,
          deviceOfflineMinutes: row.deviceOfflineMinutes,
          queueWaitMinutes: row.queueWaitMinutes,
        };
      },
    );
  }

  async list(orgId: string, options: { state?: unknown; limit?: unknown } = {}) {
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(options.limit)) || 50));
    const rows = await this.db.labAlert.findMany({
      where: { organizationId: orgId, ...(options.state === 'all' ? {} : { state: 'open' }) },
      orderBy: { openedAt: 'desc' },
      take: limit,
    });
    return rows.map(view);
  }

  /** What is wrong in one organisation now, by its settings. */
  private async conditions(orgId: string, settings: AlertSettings): Promise<Condition[]> {
    const now = Date.now();
    const out: Condition[] = [];
    const nodes = await this.db.node.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        name: true,
        status: true,
        lastHeartbeatAt: true,
        createdAt: true,
        drainedAt: true,
        revokedAt: true,
      },
    });
    const up = new Map<string, boolean>(nodes.map((n: any) => [n.id, nodeIsUp(n, now)]));
    if (settings.nodeOfflineMinutes > 0) {
      for (const n of nodes) {
        // Taken out of service on purpose (ADR-0063): being offline is expected.
        if (n.drainedAt || n.revokedAt) continue;
        const since = (n.lastHeartbeatAt ?? n.createdAt).getTime();
        if (!up.get(n.id) && now - since > settings.nodeOfflineMinutes * 60_000) {
          out.push({
            kind: 'node_offline',
            subjectType: 'node',
            subjectId: n.id,
            subjectName: n.name,
            detail: `no heartbeat since ${new Date(since).toISOString()}`,
          });
        }
      }
    }
    if (settings.deviceOfflineMinutes > 0) {
      const devices = await this.db.device.findMany({
        where: {
          organizationId: orgId,
          connectionState: { not: 'CONNECTED' },
          lifecycleState: { not: 'MAINTENANCE' },
          connectionChangedAt: { lt: new Date(now - settings.deviceOfflineMinutes * 60_000) },
        },
        select: {
          id: true,
          name: true,
          udid: true,
          nodeId: true,
          connectionState: true,
          connectionChangedAt: true,
        },
      });
      for (const d of devices) {
        // A device on a Node that is down is that Node's alert, not one more.
        if (!d.nodeId || !up.get(d.nodeId)) continue;
        out.push({
          kind: 'device_offline',
          subjectType: 'device',
          subjectId: d.id,
          subjectName: d.name || d.udid,
          detail: `${d.connectionState} since ${d.connectionChangedAt.toISOString()}`,
        });
      }
    }
    if (settings.queueWaitMinutes > 0) {
      const [q]: any[] = await this.db.$queryRawUnsafe(
        `SELECT min(queued_at) AS oldest, count(DISTINCT coalesce(group_id, id))::int AS waiting
           FROM session_requests
          WHERE organization_id = $1 AND state IN ('QUEUED', 'DISPATCHING') AND deadline_at > now()`,
        orgId,
      );
      if (q.oldest && now - new Date(q.oldest).getTime() > settings.queueWaitMinutes * 60_000) {
        out.push({
          kind: 'queue_stalled',
          subjectType: 'queue',
          subjectId: 'queue',
          subjectName: null,
          detail: `${q.waiting} waiting, the oldest since ${new Date(q.oldest).toISOString()}`,
        });
      }
    }
    return out;
  }

  /** One pass over every organisation; nothing during the grace after the Hub started. */
  async sweep(now = Date.now()): Promise<{ opened: number; resolved: number }> {
    if (now - this.startedAt < this.graceMs) return { opened: 0, resolved: 0 };
    let opened = 0;
    let resolved = 0;
    const orgs = await this.db.organization.findMany({ select: { id: true } });
    for (const { id: orgId } of orgs) {
      const found = await this.conditions(orgId, await this.settings(orgId));
      const current = new Set(found.map((c) => `${c.kind}\u0000${c.subjectId}`));
      for (const c of found) if (await this.open(orgId, c)) opened++;
      const open = await this.db.labAlert.findMany({
        where: { organizationId: orgId, state: 'open' },
      });
      for (const a of open) {
        if (!current.has(`${a.kind}\u0000${a.subjectId}`) && (await this.resolve(orgId, a.id)))
          resolved++;
      }
    }
    return { opened, resolved };
  }

  private async open(orgId: string, c: Condition): Promise<boolean> {
    return this.db.$transaction(async (tx: any) => {
      const rows: any[] = await tx.$queryRawUnsafe(
        `INSERT INTO lab_alerts (id, organization_id, kind, subject_type, subject_id, subject_name,
                                 state, detail, opened_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, now())
         ON CONFLICT (organization_id, kind, subject_id) DO UPDATE
           SET state = 'open', opened_at = now(), resolved_at = NULL, detail = EXCLUDED.detail,
               subject_name = EXCLUDED.subject_name, occurrences = lab_alerts.occurrences + 1
           WHERE lab_alerts.state = 'resolved'
         RETURNING *`,
        randomUUID(),
        orgId,
        c.kind,
        c.subjectType,
        c.subjectId,
        c.subjectName,
        c.detail,
      );
      if (!rows.length) return false;
      await enqueueWebhook(tx, orgId, 'lab_alert', payloadOf(rows[0]));
      log.warn(`Lab alert opened: ${c.kind} ${c.subjectName ?? c.subjectId} (${c.detail})`);
      return true;
    });
  }

  private async resolve(orgId: string, id: string): Promise<boolean> {
    return this.db.$transaction(async (tx: any) => {
      const rows: any[] = await tx.$queryRawUnsafe(
        `UPDATE lab_alerts SET state = 'resolved', resolved_at = now()
          WHERE id = $1 AND organization_id = $2 AND state = 'open' RETURNING *`,
        id,
        orgId,
      );
      if (!rows.length) return false;
      await enqueueWebhook(tx, orgId, 'lab_alert', payloadOf(rows[0]));
      log.info(`Lab alert resolved: ${rows[0].kind} ${rows[0].subject_name ?? rows[0].subject_id}`);
      return true;
    });
  }
}

/** The `lab_alert` webhook payload: a value not known is empty text, as for every event. */
function payloadOf(row: any): Record<string, unknown> {
  const v = view(row);
  return {
    alertId: v.id,
    kind: v.kind,
    state: v.state,
    subjectType: v.subjectType,
    subjectId: v.subjectId,
    subjectName: v.subjectName ?? '',
    detail: v.detail ?? '',
    openedAt: v.openedAt,
    resolvedAt: v.resolvedAt ?? '',
  };
}
