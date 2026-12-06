/**
 * An organisation's retention (docs/adr/0051): days per artifact kind, how much longer than the
 * Hub its audit trail is kept, and its legal hold. Org admins change it (`retention:manage`);
 * without a value the Hub's environment applies.
 *
 * A change to a kind restamps that organisation's stored artifacts of the kind in the same
 * transaction, so a shorter policy applies to what is already stored, not only to what comes next.
 */
import { audited, type AuditSink } from '../audit/AuditService';
import { HOLD_LOCK } from './ArtifactRetentionSweeper';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import { PURGED_MANUAL_SQL } from '../session/manualSessions';
import {
  expiryAfter,
  isRetainedKind,
  MAX_ARTIFACT_DAYS,
  MAX_AUDIT_DAYS,
  RETAINED_KINDS,
  type ArtifactRetention,
  type RetainedKind,
} from './policy';

/** The `retention_settings` column of each kind. */
const COLUMN: Record<RetainedKind, string> = {
  screenshot: 'screenshotDays',
  video: 'videoDays',
  device_log: 'deviceLogDays',
  network_capture: 'networkCaptureDays',
  other: 'otherDays',
};

const REASON_MAX = 500;

export interface RetentionValue {
  /** The organisation's own value, or null when the Hub's applies. 0 keeps forever. */
  days: number | null;
  /** The Hub's value from the environment. */
  hubDefault: number;
  /** What applies. */
  effective: number;
}

export interface RetentionSettingsView {
  artifacts: Record<RetainedKind, RetentionValue>;
  audit: RetentionValue;
  legalHold: boolean;
  legalHoldReason: string | null;
  updatedAt: string | null;
}

export class RetentionSettingsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** What `ArtifactService` asks when an artifact becomes available. */
export interface ArtifactExpiryPolicy {
  /** When an artifact of `kind` of the organisation completed at `completedAt` expires; null keeps it. */
  artifactExpiry(orgId: string, kind: string, completedAt: Date): Promise<Date | null>;
}

export class RetentionSettingsService implements ArtifactExpiryPolicy {
  private readonly db: any;
  private readonly audit: AuditSink | undefined;
  private readonly hubArtifacts: ArtifactRetention;
  private readonly hubAuditDays: number;

  constructor(opts: {
    db: any;
    /** `XENON_ARTIFACT_RETENTION[_<KIND>]_DAYS`. */
    artifactDefaults: ArtifactRetention;
    /** `XENON_AUDIT_RETENTION_DAYS`. */
    auditDays: number;
    audit?: AuditSink | null;
  }) {
    this.db = opts.db;
    this.hubArtifacts = opts.artifactDefaults;
    this.hubAuditDays = opts.auditDays;
    this.audit = opts.audit ?? undefined;
  }

  async artifactExpiry(orgId: string, kind: string, completedAt: Date): Promise<Date | null> {
    // App builds and kinds this Hub does not know are never deleted by age.
    if (!isRetainedKind(kind)) return null;
    const row = await this.db.retentionSettings.findUnique({ where: { organizationId: orgId } });
    const own = row?.[COLUMN[kind]];
    return expiryAfter(completedAt, typeof own === 'number' ? own : this.hubArtifacts[kind]);
  }

  async view(orgId: string): Promise<RetentionSettingsView> {
    const row = await this.db.retentionSettings.findUnique({ where: { organizationId: orgId } });
    return this.toView(row);
  }

  /**
   * Changes only what the body names: `artifacts.<kind>` (days, 0 forever, null for the Hub's),
   * `auditDays` (null, 0, or at least the Hub's), `legalHold` and `legalHoldReason`.
   */
  async update(
    principal: Principal,
    body: Record<string, unknown>,
  ): Promise<RetentionSettingsView> {
    const orgId = principal.orgId;
    const change = this.parse(body);
    const before = await this.view(orgId);
    const data: Record<string, unknown> = {};
    for (const [kind, days] of Object.entries(change.artifacts) as [
      RetainedKind,
      number | null,
    ][]) {
      data[COLUMN[kind]] = days;
    }
    if (change.auditDays !== undefined) data.auditDays = change.auditDays;
    if (change.legalHold !== undefined) data.legalHold = change.legalHold;
    if (change.legalHoldReason !== undefined) data.legalHoldReason = change.legalHoldReason;
    data.updatedBy = principal.actor.id;

    const after = await audited(
      this.audit,
      {
        orgId,
        action: 'retention.settings_update',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        // Flat detail of at most twelve keys: the artifact days as one compact string each way.
        detail: {
          artifactsBefore: compact(before.artifacts),
          artifactsAfter: compact(this.merge(before, change).artifacts),
          auditDaysBefore: before.audit.days,
          auditDaysAfter: change.auditDays !== undefined ? change.auditDays : before.audit.days,
          legalHoldBefore: before.legalHold,
          legalHoldAfter: change.legalHold ?? before.legalHold,
        },
      },
      () =>
        this.db.$transaction(async (tx: any) => {
          // Waits for sweep batches in flight, so none deletes past a hold that is now on.
          if (change.legalHold === true) {
            await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${HOLD_LOCK})`);
          }
          const row = await tx.retentionSettings.upsert({
            where: { organizationId: orgId },
            create: { organizationId: orgId, ...data },
            update: data,
          });
          // What is already stored follows the new value, except what a purged manual session
          // left: the purge made it due, and the artifact sweep is about to delete it.
          for (const kind of Object.keys(change.artifacts) as RetainedKind[]) {
            const own = row[COLUMN[kind]];
            const days = typeof own === 'number' ? own : this.hubArtifacts[kind];
            await tx.$executeRawUnsafe(
              `UPDATE "artifacts"
                  SET "expires_at" = CASE WHEN $3::int = 0 THEN NULL
                        ELSE COALESCE("completed_at", "created_at") + $3::int * interval '1 day' END
                WHERE "organization_id" = $1 AND "kind" = $2 AND "status" = 'AVAILABLE'
                  AND NOT ("session_id" IS NOT NULL
                           AND ${PURGED_MANUAL_SQL('"artifacts"."session_id"', '$1')})`,
              orgId,
              kind,
              days,
            );
          }
          return row;
        }),
    );
    return this.toView(after);
  }

  private parse(body: Record<string, unknown>): {
    artifacts: Partial<Record<RetainedKind, number | null>>;
    auditDays?: number | null;
    legalHold?: boolean;
    legalHoldReason?: string | null;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new RetentionSettingsError('the body is an object');
    }
    const known = ['artifacts', 'auditDays', 'legalHold', 'legalHoldReason'];
    const unknown = Object.keys(body).filter((k) => !known.includes(k));
    if (unknown.length) throw new RetentionSettingsError(`unknown field ${unknown[0]}`);

    const artifacts: Partial<Record<RetainedKind, number | null>> = {};
    if (body.artifacts !== undefined) {
      const a = body.artifacts;
      if (!a || typeof a !== 'object' || Array.isArray(a)) {
        throw new RetentionSettingsError('artifacts is an object of days per kind');
      }
      for (const [kind, v] of Object.entries(a as Record<string, unknown>)) {
        if (!isRetainedKind(kind)) {
          throw new RetentionSettingsError(
            `artifacts.${kind} is not a kind with retention (${RETAINED_KINDS.join(', ')})`,
          );
        }
        if (
          v !== null &&
          !(Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_ARTIFACT_DAYS)
        ) {
          throw new RetentionSettingsError(
            `artifacts.${kind} is null or a whole number of days from 0 (keep forever) to ${MAX_ARTIFACT_DAYS}`,
          );
        }
        artifacts[kind] = v as number | null;
      }
    }

    let auditDays: number | null | undefined;
    if (body.auditDays !== undefined) {
      const v = body.auditDays;
      if (
        v !== null &&
        !(Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_AUDIT_DAYS)
      ) {
        throw new RetentionSettingsError(
          `auditDays is null or a whole number of days from 0 (keep forever) to ${MAX_AUDIT_DAYS}`,
        );
      }
      // The trail holds admins to account: it may be kept longer than the Hub's, never shorter.
      if (typeof v === 'number' && v !== 0) {
        if (this.hubAuditDays === 0) {
          throw new RetentionSettingsError(
            'this Hub keeps audit records forever; auditDays may only be null or 0',
          );
        }
        if (v < this.hubAuditDays) {
          throw new RetentionSettingsError(
            `auditDays may not be shorter than the Hub's ${this.hubAuditDays} days`,
          );
        }
      }
      auditDays = v as number | null;
    }

    let legalHold: boolean | undefined;
    if (body.legalHold !== undefined) {
      if (typeof body.legalHold !== 'boolean') {
        throw new RetentionSettingsError('legalHold is true or false');
      }
      legalHold = body.legalHold;
    }

    let legalHoldReason: string | null | undefined;
    if (body.legalHoldReason !== undefined) {
      const r = body.legalHoldReason;
      if (r !== null && typeof r !== 'string') {
        throw new RetentionSettingsError('legalHoldReason is a string or null');
      }
      // eslint-disable-next-line no-control-regex
      const clean = typeof r === 'string' ? r.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : null;
      if (clean && clean.length > REASON_MAX) {
        throw new RetentionSettingsError(`legalHoldReason is at most ${REASON_MAX} characters`);
      }
      legalHoldReason = clean || null;
    }
    return { artifacts, auditDays, legalHold, legalHoldReason };
  }

  private merge(
    before: RetentionSettingsView,
    change: { artifacts: Partial<Record<RetainedKind, number | null>> },
  ): RetentionSettingsView {
    const artifacts = { ...before.artifacts };
    for (const [kind, days] of Object.entries(change.artifacts) as [
      RetainedKind,
      number | null,
    ][]) {
      artifacts[kind] = this.value(days, this.hubArtifacts[kind]);
    }
    return { ...before, artifacts };
  }

  private value(days: number | null | undefined, hubDefault: number): RetentionValue {
    const own = typeof days === 'number' ? days : null;
    return { days: own, hubDefault, effective: own ?? hubDefault };
  }

  /** An organisation's audit days never take less than the Hub's (it may have grown since). */
  private auditValue(days: number | null | undefined): RetentionValue {
    const v = this.value(days, this.hubAuditDays);
    if (v.days !== null && v.days !== 0 && this.hubAuditDays !== 0) {
      v.effective = Math.max(v.days, this.hubAuditDays);
    }
    if (v.days !== null && v.days !== 0 && this.hubAuditDays === 0) v.effective = 0;
    return v;
  }

  private toView(row: any): RetentionSettingsView {
    const artifacts = {} as Record<RetainedKind, RetentionValue>;
    for (const kind of RETAINED_KINDS) {
      artifacts[kind] = this.value(row?.[COLUMN[kind]], this.hubArtifacts[kind]);
    }
    return {
      artifacts,
      audit: this.auditValue(row?.auditDays),
      legalHold: row?.legalHold === true,
      legalHoldReason: row?.legalHoldReason ?? null,
      updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    };
  }
}

/** `screenshot=30,video=hub` for the audit trail: the organisation's own value per kind. */
function compact(artifacts: Record<RetainedKind, RetentionValue>): string {
  return RETAINED_KINDS.map((k) => `${k}=${artifacts[k].days ?? 'hub'}`).join(',');
}
