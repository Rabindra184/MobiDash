/**
 * Deletes expired artifacts (docs/adr/0051). Runs on every Hub; rows are claimed with
 * `FOR UPDATE SKIP LOCKED`, so several Hubs sweep different rows at once.
 *
 * 1. PENDING rows whose last upload URL (plus grace) has expired become FAILED ("upload
 *    abandoned"): no URL is issued for a FAILED row, so nothing lands in its key afterwards.
 * 2. Expired rows go in batches: their objects first, then the rows whose object is gone. A row
 *    of an organisation on legal hold stays if it is AVAILABLE, and a row an app-library entry
 *    references is never taken.
 * 3. One `artifact.retention_purge` audit record per organisation per run, with counts only.
 */
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { SYSTEM_ACTOR } from '../audit/context';
import { FAILED_KEEP_DAYS, PENDING_GRACE_MS } from './policy';

const log = createLogger('ArtifactRetention');

/** Advisory lock key between sweep batches (shared) and turning a legal hold on (exclusive). */
export const HOLD_LOCK = `hashtext('xenon.retention.legal-hold')`;

/** The database's clock, as the `timestamp(3)` columns store it (UTC). */
const NOW = `(now() AT TIME ZONE 'utc')`;

export const SWEEP_INTERVAL_MS = 10 * 60_000;
const FIRST_SWEEP_MS = 60_000;
const BATCH = 100;
/** Batches per run: a run ends after this many, and the next run carries on. */
const MAX_BATCHES = 50;
/** Object deletes in flight at once. */
const DELETE_CONCURRENCY = 8;

/** The bucket, as far as the sweep needs it. */
export interface ObjectDeleter {
  delete(key: string): Promise<void>;
}

interface Tally {
  deleted: number;
  bytes: number;
  abandoned: number;
  failedRemoved: number;
  byKind: Record<string, number>;
}

export interface SweepResult {
  abandoned: number;
  deleted: number;
  bytes: number;
  /** Rows whose object could not be deleted; kept for the next run. */
  kept: number;
}

export class ArtifactRetentionSweeper {
  private readonly db: any;
  private readonly store: ObjectDeleter;
  private readonly audit: AuditSink | undefined;
  private readonly uploadTtlMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SweepResult> | null = null;

  constructor(opts: {
    db: any;
    store: ObjectDeleter;
    /** `XENON_ARTIFACT_UPLOAD_TTL_S` in ms: rows from before ADR-0051 have no PENDING expiry. */
    uploadTtlMs: number;
    audit?: AuditSink | null;
  }) {
    this.db = opts.db;
    this.store = opts.store;
    this.uploadTtlMs = opts.uploadTtlMs;
    this.audit = opts.audit ?? undefined;
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      this.sweep().catch((err) => log.error(`Artifact retention sweep failed: ${err?.message}`));
    };
    this.timer = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, SWEEP_INTERVAL_MS);
      this.timer.unref();
    }, FIRST_SWEEP_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      clearInterval(this.timer);
    }
    this.timer = null;
  }

  /** One run; a call while one is running joins it. */
  sweep(): Promise<SweepResult> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<SweepResult> {
    const tallies = new Map<string, Tally>();
    const tally = (org: string): Tally => {
      let t = tallies.get(org);
      if (!t) {
        t = { deleted: 0, bytes: 0, abandoned: 0, failedRemoved: 0, byKind: {} };
        tallies.set(org, t);
      }
      return t;
    };

    const abandoned: { organization_id: string }[] = await this.db.$queryRawUnsafe(
      `UPDATE "artifacts"
          SET "status" = 'FAILED', "failure_reason" = 'upload abandoned',
              "completed_at" = ${NOW},
              "expires_at" = ${NOW} + $2::int * interval '1 day'
        WHERE "status" = 'PENDING'
          AND COALESCE("expires_at", "created_at" + $1::bigint * interval '1 millisecond') < ${NOW}
        RETURNING "organization_id"`,
      this.uploadTtlMs + PENDING_GRACE_MS,
      FAILED_KEEP_DAYS,
    );
    for (const r of abandoned) tally(r.organization_id).abandoned++;
    // FAILED rows from before ADR-0051 carry no expiry: give them the same seven days.
    await this.db.$executeRawUnsafe(
      `UPDATE "artifacts"
          SET "expires_at" = COALESCE("completed_at", "created_at") + $1::int * interval '1 day'
        WHERE "status" = 'FAILED' AND "expires_at" IS NULL`,
      FAILED_KEEP_DAYS,
    );

    let deleted = 0;
    let bytes = 0;
    // Rows whose object would not go: left for the next run, not retried in this one.
    const kept: string[] = [];
    for (let i = 0; i < MAX_BATCHES; i++) {
      const batch = await this.batch(kept);
      for (const r of batch.removed) {
        const t = tally(r.organization_id);
        const size = Number(r.size_bytes);
        if (r.status === 'AVAILABLE') {
          t.deleted++;
          t.bytes += size;
          t.byKind[r.kind] = (t.byKind[r.kind] ?? 0) + 1;
          deleted++;
          bytes += size;
        } else {
          t.failedRemoved++;
        }
      }
      // A bucket that refuses a whole batch will refuse the next: leave the rest for the next run.
      if (batch.claimed < BATCH || (batch.claimed > 0 && batch.removed.length === 0)) break;
    }

    for (const [orgId, t] of tallies) {
      if (!t.deleted && !t.abandoned && !t.failedRemoved) continue;
      await this.audit?.record({
        orgId,
        action: 'artifact.retention_purge',
        actor: SYSTEM_ACTOR,
        target: { type: 'organization', id: orgId },
        detail: {
          deleted: t.deleted,
          bytes: t.bytes,
          abandonedUploads: t.abandoned,
          failedRowsRemoved: t.failedRemoved,
          ...t.byKind,
        },
      });
    }
    if (deleted || abandoned.length || kept.length) {
      log.info(
        `Artifact retention: ${deleted} expired artifact(s) deleted (${bytes} bytes), ` +
          `${abandoned.length} upload(s) abandoned, ${kept.length} kept for the next run`,
      );
    }
    return { abandoned: abandoned.length, deleted, bytes, kept: kept.length };
  }

  /** Claims one batch, deletes its objects, then the rows whose object is gone. */
  private batch(skip: string[]): Promise<{
    claimed: number;
    removed: { organization_id: string; kind: string; status: string; size_bytes: bigint }[];
  }> {
    return this.db.$transaction(
      async (tx: any) => {
        // Shared with other sweeps; turning a legal hold on takes it exclusively, so a hold
        // never lands in the middle of a batch that already claimed the organisation's rows.
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(${HOLD_LOCK})`);
        const rows: { id: string; object_key: string }[] = await tx.$queryRawUnsafe(
          `SELECT a."id", a."object_key"
             FROM "artifacts" a
            WHERE a."expires_at" IS NOT NULL AND a."expires_at" < ${NOW}
              AND a."id" <> ALL($1::text[])
              AND NOT EXISTS (SELECT 1 FROM "library_apps" l WHERE l."artifact_id" = a."id")
              AND (a."status" <> 'AVAILABLE' OR NOT EXISTS (
                    SELECT 1 FROM "retention_settings" r
                     WHERE r."organization_id" = a."organization_id" AND r."legal_hold"))
            ORDER BY a."expires_at"
            LIMIT ${BATCH}
            FOR UPDATE OF a SKIP LOCKED`,
          skip,
        );
        const gone: string[] = [];
        for (let i = 0; i < rows.length; i += DELETE_CONCURRENCY) {
          await Promise.all(
            rows.slice(i, i + DELETE_CONCURRENCY).map(async (row) => {
              try {
                await this.store.delete(row.object_key);
                gone.push(row.id);
              } catch (err: any) {
                // Never the key's signed URL; the key names only the organisation and the id.
                log.warn(
                  `could not delete the object of artifact ${row.id}: ${err?.message ?? err}`,
                );
                skip.push(row.id);
              }
            }),
          );
        }
        const removed = gone.length
          ? await tx.$queryRawUnsafe(
              `DELETE FROM "artifacts" WHERE "id" = ANY($1::text[])
               RETURNING "organization_id", "kind", "status", "size_bytes"`,
              gone,
            )
          : [];
        return { claimed: rows.length, removed };
      },
      // Bucket deletes run inside the transaction that holds the rows.
      { timeout: 120_000, maxWait: 10_000 },
    );
  }
}
