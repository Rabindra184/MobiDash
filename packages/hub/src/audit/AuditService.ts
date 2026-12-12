import { createLogger } from '@xenon-device-management/core';
import { currentAuditContext, SYSTEM_ACTOR, type AuditActor } from './context';

const log = createLogger('Audit');

/** Every audited action (ADR-0014). */
export type AuditAction =
  | 'auth.sign_in'
  | 'auth.sign_out'
  | 'auth.password_change'
  | 'auth.password_reset'
  | 'auth.reset_link'
  | 'auth.sso.login'
  | 'auth.sso.denied'
  | 'auth.sso.break_glass_login'
  | 'auth.mfa.enroll'
  | 'auth.mfa.disable'
  | 'auth.mfa.recovery_codes'
  | 'auth.mfa.recovery_code_used'
  | 'member.mfa_reset'
  | 'security.update'
  | 'auth.ip_denied'
  | 'api_key.create'
  | 'api_key.revoke'
  | 'service_account.create'
  | 'service_account.update'
  | 'member.invite'
  | 'member.join'
  | 'member.role_change'
  | 'member.remove'
  | 'member.break_glass'
  | 'user.email_change'
  | 'session.create'
  | 'session.end'
  | 'device.maintenance_enter'
  | 'device.maintenance_exit'
  | 'device.quarantine'
  | 'device.unquarantine'
  | 'reservation.create'
  | 'reservation.extend'
  | 'reservation.release'
  | 'booking.create'
  | 'booking.cancel'
  | 'booking.start'
  | 'booking.delay'
  | 'booking.miss'
  | 'booking.end'
  | 'sdk_lease.create'
  | 'sdk_lease.extend'
  | 'sdk_lease.release'
  | 'sdk_lease.end'
  | 'selector.mark_fixed'
  | 'selector.cancel_verification'
  | 'selector.mute'
  | 'selector.unmute'
  | 'selector.digest_sent'
  | 'lab.alert_settings'
  | 'ai_settings.update'
  | 'healing.settings_update'
  | 'retention.settings_update'
  | 'artifact.retention_purge'
  | 'ai_settings.test'
  | 'sso.update'
  | 'sso.enable'
  | 'sso.disable'
  | 'session.network_capture'
  | 'control.take'
  | 'control.release'
  | 'stream.share'
  | 'app.upload'
  | 'app.delete'
  | 'app.install'
  | 'app.uninstall'
  | 'app.launch'
  | 'app.terminate'
  | 'session.screenshot'
  | 'session.configure_device'
  | 'session.network_change'
  | 'session.device_log_view'
  | 'session.clipboard_read'
  | 'session.inspector_attach'
  | 'session.network_live_view'
  | 'pool.create'
  | 'pool.update'
  | 'pool.delete'
  | 'group.create'
  | 'group.update'
  | 'group.delete'
  | 'device.metadata_update'
  | 'node_enrollment_token.create'
  | 'node_enrollment_token.revoke'
  | 'node.enroll'
  | 'node.certificate_pin'
  | 'node.certificate_mismatch'
  | 'node.drain'
  | 'node.undrain'
  | 'node.revoke'
  | 'node.restore'
  | 'network_tunnel.create'
  | 'network_tunnel.close'
  | 'network_tunnel.connect'
  | 'network_tunnel.disconnect'
  | 'network_tunnel.use'
  | 'webhook.create'
  | 'webhook.update'
  | 'webhook.delete'
  | 'webhook.rotate_secret'
  | 'webhook.test'
  | 'webhook.redeliver'
  | 'webhook.disable'
  | 'legacy.access'
  | 'permission.denied'
  | 'audit.export'
  | 'session.bug_report'
  | 'session.ai_diagnosis'
  | 'session.ai_vision'
  | 'session.mark_remove'
  | 'session.bookmark_remove'
  | 'session.proof_bundle'
  | 'session.recording_start'
  | 'session.recording_stop'
  | 'session.recording_burn'
  | 'session.keep'
  | 'session.manual_purge'
  | 'build.report'
  | 'build.info'
  | 'team.create'
  | 'team.update'
  | 'team.delete'
  | 'team.member_add'
  | 'team.member_remove'
  | 'oauth.consent'
  | 'oauth.grant_revoke'
  | 'oauth.refresh_reuse';

export const AUDIT_ACTIONS: readonly AuditAction[] = [
  'auth.sign_in',
  'auth.sign_out',
  'auth.password_change',
  'auth.password_reset',
  'auth.reset_link',
  'auth.sso.login',
  'auth.sso.denied',
  'auth.sso.break_glass_login',
  'api_key.create',
  'api_key.revoke',
  'service_account.create',
  'service_account.update',
  'member.invite',
  'member.join',
  'member.role_change',
  'member.remove',
  'member.break_glass',
  'user.email_change',
  'session.create',
  'session.end',
  'device.maintenance_enter',
  'device.maintenance_exit',
  'device.quarantine',
  'device.unquarantine',
  'reservation.create',
  'reservation.extend',
  'reservation.release',
  'booking.create',
  'booking.cancel',
  'booking.start',
  'booking.delay',
  'booking.miss',
  'booking.end',
  'sdk_lease.create',
  'sdk_lease.extend',
  'sdk_lease.release',
  'sdk_lease.end',
  'selector.mark_fixed',
  'selector.cancel_verification',
  'selector.mute',
  'selector.unmute',
  'selector.digest_sent',
  'lab.alert_settings',
  'ai_settings.update',
  'healing.settings_update',
  'retention.settings_update',
  'artifact.retention_purge',
  'ai_settings.test',
  'sso.update',
  'sso.enable',
  'sso.disable',
  'session.network_capture',
  'control.take',
  'control.release',
  'stream.share',
  'app.upload',
  'app.delete',
  'app.install',
  'app.uninstall',
  'app.launch',
  'app.terminate',
  'session.screenshot',
  'session.configure_device',
  'session.network_change',
  'session.device_log_view',
  'session.clipboard_read',
  'session.inspector_attach',
  'session.network_live_view',
  'pool.create',
  'pool.update',
  'pool.delete',
  'group.create',
  'group.update',
  'group.delete',
  'device.metadata_update',
  'node_enrollment_token.create',
  'node_enrollment_token.revoke',
  'node.enroll',
  'node.certificate_pin',
  'node.certificate_mismatch',
  'node.drain',
  'node.undrain',
  'node.revoke',
  'node.restore',
  'network_tunnel.create',
  'network_tunnel.close',
  'network_tunnel.connect',
  'network_tunnel.disconnect',
  'network_tunnel.use',
  'webhook.create',
  'webhook.update',
  'webhook.delete',
  'webhook.rotate_secret',
  'webhook.test',
  'webhook.redeliver',
  'webhook.disable',
  'legacy.access',
  'permission.denied',
  'audit.export',
  'session.bug_report',
  'session.ai_diagnosis',
  'session.ai_vision',
  'session.mark_remove',
  'session.bookmark_remove',
  'session.proof_bundle',
  'session.recording_start',
  'session.recording_stop',
  'session.recording_burn',
  'session.keep',
  'session.manual_purge',
  'build.report',
  'build.info',
  'team.create',
  'team.update',
  'team.delete',
  'team.member_add',
  'team.member_remove',
  'oauth.consent',
  'oauth.grant_revoke',
  'oauth.refresh_reuse',
];

export type AuditOutcome = 'success' | 'failure';
export type AuditDetail = Record<string, string | number | boolean | null>;

export interface AuditEventInput {
  orgId: string;
  action: AuditAction;
  target?: { type: string; id: string } | null;
  outcome?: AuditOutcome;
  reason?: string | null;
  detail?: AuditDetail;
  /** Defaults to the running request's actor, else the `system` actor. */
  actor?: AuditActor;
  /** Defaults to the running request's address. */
  ip?: string | null;
}

/** What services depend on: one call per action. */
export interface AuditSink {
  /** Never throws: a failed write is logged. */
  record(event: AuditEventInput): Promise<void>;
}

export const NO_AUDIT: AuditSink = { record: async () => undefined };

export interface AuditRecord {
  id: string;
  orgId: string;
  occurredAt: string;
  actor: { type: string; id: string; keyId: string | null };
  action: string;
  target: { type: string; id: string } | null;
  outcome: AuditOutcome;
  reason: string | null;
  ip: string | null;
  detail: AuditDetail | null;
}

export interface AuditFilter {
  action?: string;
  actorId?: string;
  targetType?: string;
  targetId?: string;
  outcome?: AuditOutcome;
  from?: Date;
  to?: Date;
}

const REASON_MAX = 300;
const DETAIL_KEYS_MAX = 12;
const DETAIL_VALUE_MAX = 200;
const ID_MAX = 200;
export const LIST_LIMIT_MAX = 500;
export const EXPORT_LIMIT_MAX = 100_000;
const EXPORT_BATCH = 1_000;
const DEDUPE_WINDOW_MS = 10 * 60_000;
const DEDUPE_MAX = 10_000;
const DAY_MS = 24 * 60 * 60_000;

function clip(s: string | null | undefined, max: number): string | null {
  if (s === null || s === undefined) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function cleanDetail(detail: AuditDetail | undefined): AuditDetail | null {
  if (!detail) return null;
  const out: AuditDetail = {};
  for (const [k, v] of Object.entries(detail).slice(0, DETAIL_KEYS_MAX)) {
    if (v === undefined) continue;
    out[clip(k, 40)!] = typeof v === 'string' ? clip(v, DETAIL_VALUE_MAX) : v;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * A short reason for a refused action: the first line of the Hub's own error message. A database
 * error's message carries file paths, query fragments and sometimes arguments, so only its code is
 * kept.
 */
export function failureReason(err: unknown): string {
  const e = err as (Error & { code?: unknown; clientVersion?: unknown }) | undefined;
  if (e && (e.clientVersion !== undefined || /^Prisma/.test(e.name ?? ''))) {
    return `database error${typeof e.code === 'string' ? ` ${e.code}` : ''}`;
  }
  const message = (e?.message || e?.name || 'error').split('\n')[0];
  return clip(message, REASON_MAX)!;
}

/**
 * Runs `fn` and records `event` as its success, or as a failure (with the error's message) when it
 * throws; the error is rethrown. For actions whose refusals are errors.
 */
export async function audited<T>(
  sink: AuditSink | undefined,
  event: AuditEventInput,
  fn: () => Promise<T>,
  /** Extra detail once the result is known. */
  after?: (result: T) => Partial<AuditEventInput>,
): Promise<T> {
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    await sink?.record({ ...event, outcome: 'failure', reason: failureReason(err) });
    throw err;
  }
  await sink?.record({ ...event, outcome: 'success', ...(after ? after(result) : {}) });
  return result;
}

function toRecord(row: any): AuditRecord {
  return {
    id: String(row.id),
    orgId: row.organizationId,
    occurredAt: new Date(row.occurredAt).toISOString(),
    actor: { type: row.actorType, id: row.actorId, keyId: row.keyId ?? null },
    action: row.action,
    target: row.targetType ? { type: row.targetType, id: row.targetId ?? '' } : null,
    outcome: row.outcome,
    reason: row.reason ?? null,
    ip: row.ip ?? null,
    detail: row.detail ?? null,
  };
}

export interface AuditServiceOptions {
  /** Days records are kept; 0 keeps them forever. 365 by default. */
  retentionDays?: number;
  /** How often the retention sweep runs; hourly by default. */
  sweepIntervalMs?: number;
  now?: () => number;
}

/**
 * The organisation-scoped, append-only audit trail (ADR-0014). Services call `record`; the API
 * reads with `list` and `export`. There is no update or delete, only the retention sweep.
 */
export class AuditService implements AuditSink {
  private readonly retentionDays: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: any,
    options: AuditServiceOptions = {},
  ) {
    this.retentionDays = options.retentionDays ?? 365;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60 * 60_000;
    this.now = options.now ?? Date.now;
  }

  async record(event: AuditEventInput): Promise<void> {
    const ctx = currentAuditContext();
    const actor = event.actor ?? ctx?.actor ?? SYSTEM_ACTOR;
    // The Hub acting on its own has no address, even when a request happened to trigger it.
    const ip = event.ip !== undefined ? event.ip : actor.type === 'system' ? null : ctx?.ip;
    try {
      await this.db.auditEvent.create({
        data: {
          organizationId: event.orgId,
          actorType: actor.type,
          actorId: clip(actor.id, ID_MAX)!,
          keyId: actor.keyId ?? null,
          action: event.action,
          targetType: event.target ? clip(event.target.type, 40) : null,
          targetId: event.target ? clip(event.target.id, ID_MAX) : null,
          outcome: event.outcome ?? 'success',
          reason: clip(event.reason, REASON_MAX),
          ip: clip(ip ?? null, 64),
          detail: cleanDetail(event.detail) ?? undefined,
        },
      });
    } catch (err) {
      log.error(
        `Audit record ${event.action} (${event.outcome ?? 'success'}) for organisation ` +
          `${event.orgId} not written: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Records `event` unless one with the same `key` was recorded in the last 10 minutes by this
   * process: for actions a polling client would repeat (legacy use, permission denials).
   */
  async recordThrottled(key: string, event: AuditEventInput): Promise<void> {
    const now = this.now();
    const last = this.seen.get(key);
    if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return;
    this.seen.delete(key);
    this.seen.set(key, now);
    while (this.seen.size > DEDUPE_MAX) this.seen.delete(this.seen.keys().next().value!);
    await this.record(event);
  }

  /** The organisation's records, newest first, `limit` of them before cursor `before`. */
  async list(
    orgId: string,
    filter: AuditFilter = {},
    page: { limit?: number; before?: string } = {},
  ): Promise<{ events: AuditRecord[]; next: string | null }> {
    const limit = Math.min(Math.max(page.limit ?? 100, 1), LIST_LIMIT_MAX);
    const rows = await this.db.auditEvent.findMany({
      where: this.where(orgId, filter, page.before),
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const more = rows.length > limit;
    const events = rows.slice(0, limit).map(toRecord);
    return { events, next: more ? events[events.length - 1].id : null };
  }

  /**
   * Yields the organisation's matching records, newest first, at most `limit` (100 000 by
   * default). Records the export itself before yielding anything.
   */
  async *export(
    orgId: string,
    filter: AuditFilter = {},
    page: { limit?: number; before?: string } = {},
  ): AsyncGenerator<AuditRecord> {
    const limit = Math.min(Math.max(page.limit ?? EXPORT_LIMIT_MAX, 1), EXPORT_LIMIT_MAX);
    await this.record({
      orgId,
      action: 'audit.export',
      detail: {
        filterAction: filter.action ?? null,
        filterActor: filter.actorId ?? null,
        from: filter.from?.toISOString() ?? null,
        to: filter.to?.toISOString() ?? null,
      },
    });
    let before = page.before;
    let sent = 0;
    while (sent < limit) {
      const take = Math.min(EXPORT_BATCH, limit - sent);
      const rows = await this.db.auditEvent.findMany({
        where: this.where(orgId, filter, before),
        orderBy: { id: 'desc' },
        take,
      });
      for (const row of rows) yield toRecord(row);
      sent += rows.length;
      if (rows.length < take) return;
      before = String(rows[rows.length - 1].id);
    }
  }

  /**
   * Deletes records older than the retention period; returns how many. An organisation's own
   * `retention_settings.audit_days` (never shorter than the Hub's, docs/adr/0051) replaces the
   * Hub's period for it, and its legal hold keeps everything.
   */
  async purgeExpired(): Promise<number> {
    if (this.retentionDays <= 0) return 0;
    const now = new Date(this.now());
    const cutoff = new Date(now.getTime() - this.retentionDays * DAY_MS);
    return this.db.$transaction(async (tx: any) => {
      // The trigger refuses DELETE unless this transaction says it is the retention sweep.
      await tx.$executeRawUnsafe(`SET LOCAL xenon.audit_purge = 'on'`);
      const byHub = await tx.$executeRawUnsafe(
        `DELETE FROM "audit_events" a
          WHERE a."occurred_at" < $1
            AND NOT EXISTS (SELECT 1 FROM "retention_settings" r
                             WHERE r."organization_id" = a."organization_id"
                               AND (r."legal_hold" OR r."audit_days" IS NOT NULL))`,
        cutoff,
      );
      // audit_days 0 keeps forever. A number was at least the Hub's when saved; the Hub's may have
      // grown since, and an organisation never keeps less than it.
      const byOrg = await tx.$executeRawUnsafe(
        `DELETE FROM "audit_events" a
          USING "retention_settings" r
          WHERE r."organization_id" = a."organization_id"
            AND NOT r."legal_hold" AND r."audit_days" > 0
            AND a."occurred_at" < ($1::timestamptz AT TIME ZONE 'utc')
                                 - GREATEST(r."audit_days", $2::int) * interval '1 day'`,
        now.toISOString(),
        this.retentionDays,
      );
      return Number(byHub) + Number(byOrg);
    });
  }

  startRetentionSweep(): void {
    if (this.timer || this.retentionDays <= 0) return;
    this.timer = setInterval(() => {
      this.purgeExpired()
        .then((n) => n > 0 && log.info(`Audit retention: removed ${n} record(s)`))
        .catch((err) => log.error(`Audit retention sweep failed: ${err?.message}`));
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  stopRetentionSweep(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private where(orgId: string, f: AuditFilter, before?: string): any {
    const where: any = { organizationId: orgId };
    if (f.action) where.action = f.action;
    if (f.actorId) where.actorId = f.actorId;
    if (f.targetType) where.targetType = f.targetType;
    if (f.targetId) where.targetId = f.targetId;
    if (f.outcome) where.outcome = f.outcome;
    if (f.from || f.to) {
      where.occurredAt = {};
      if (f.from) where.occurredAt.gte = f.from;
      if (f.to) where.occurredAt.lt = f.to;
    }
    if (before !== undefined) where.id = { lt: BigInt(before) };
    return where;
  }
}
