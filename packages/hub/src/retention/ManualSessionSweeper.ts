/**
 * Purges manual sessions (the dashboard's take control) the tester never kept, a grace period
 * after they ended. Runs on every Hub; rows are claimed with `FOR UPDATE SKIP LOCKED`, so several
 * Hubs sweep different rows at once and each row goes once.
 *
 * Per batch, in one transaction under the legal-hold lock (shared, as the artifact sweep takes
 * it): claim ended, unkept manual rows past the grace of organisations not on hold; delete the
 * `Session` rows, re-checking that they are still unkept; then, for the rows actually deleted,
 * everything filed under them in their organisation, and expire their artifacts so the artifact
 * sweep deletes object then row. A keep locks the same row: a row a keep holds is skipped (and
 * kept once it commits), and a keep that waits on a claimed row finds it gone. The access
 * record (the session request, the lease, device events, audit) is never touched; the request
 * outliving the row is what refuses a late upload or a retention restamp for a purged session
 * (`PURGED_MANUAL_SQL`). One `session.manual_purge` audit record per organisation per run, with
 * counts only.
 */
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { SYSTEM_ACTOR } from '../audit/context';
import { UNKEPT_MANUAL_SQL } from '../session/manualSessions';
import { HOLD_LOCK } from './ArtifactRetentionSweeper';

const log = createLogger('ManualSessionSweeper');

/** The database's clock, as the `timestamp(3)` columns store it (UTC). */
const NOW = `(now() AT TIME ZONE 'utc')`;

export const SWEEP_INTERVAL_MS = 10 * 60_000;
const FIRST_SWEEP_MS = 60_000;
const BATCH = 100;
/** Batches per run: a run ends after this many, and the next run carries on. */
const MAX_BATCHES = 50;

/** Tables of rows filed under a session, each with the audit count it adds to. */
const CHILDREN = [
  ['session_commands', 'commands'],
  ['session_crashes', 'crashes'],
  ['session_metric_batches', 'metricBatches'],
  ['session_performance', 'performance'],
  ['recording_marks', 'marks'],
  ['recording_bookmarks', 'bookmarks'],
  ['healing_events', 'heals'],
] as const;

type Count = (typeof CHILDREN)[number][1] | 'sessions' | 'artifactsExpired';
type Tally = Record<Count, number>;

const emptyTally = (): Tally => ({
  sessions: 0,
  commands: 0,
  crashes: 0,
  metricBatches: 0,
  performance: 0,
  marks: 0,
  bookmarks: 0,
  heals: 0,
  artifactsExpired: 0,
});

export class ManualSessionSweeper {
  private readonly db: any;
  private readonly audit: AuditSink | undefined;
  private readonly graceMs: number;
  private readonly now: (() => Date) | undefined;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<{ purged: number }> | null = null;
  /** Set by `stop`: a run in flight ends after the batch it is in. */
  private stopped = false;

  constructor(opts: {
    db: any;
    audit?: AuditSink;
    /** `XENON_MANUAL_SESSION_GRACE_HOURS` in ms: how long an ended, unkept session stays. */
    graceMs: number;
    /** Tests only: the clock the grace is measured against. Otherwise the database's. */
    now?: () => Date;
  }) {
    this.db = opts.db;
    this.audit = opts.audit;
    this.graceMs = opts.graceMs;
    this.now = opts.now;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const tick = () => {
      this.sweep().catch((err) => log.error(`Manual session sweep failed: ${err?.message}`));
    };
    this.timer = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, SWEEP_INTERVAL_MS);
      this.timer.unref();
    }, FIRST_SWEEP_MS);
    this.timer.unref();
  }

  /**
   * Stops the timer, ends a run in flight after the batch it is in (each batch commits or rolls
   * back whole; the rest wait for a later run), and resolves once that run has finished and
   * audited what it purged.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      clearInterval(this.timer);
    }
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** One run; a call while one is running joins it. */
  sweep(): Promise<{ purged: number }> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<{ purged: number }> {
    const tallies = new Map<string, Tally>();
    let purged = 0;
    try {
      for (let i = 0; i < MAX_BATCHES && !this.stopped; i++) {
        const batch = await this.batch();
        purged += batch.purged;
        // Counted only once its transaction committed.
        for (const [orgId, t] of batch.counts) {
          const sum = tallies.get(orgId) ?? emptyTally();
          for (const k of Object.keys(t) as Count[]) sum[k] += t[k];
          tallies.set(orgId, sum);
        }
        if (batch.claimed < BATCH) break;
      }
    } finally {
      // What committed is audited even when a later batch failed, each organisation on its own:
      // one that cannot be recorded neither skips the others nor fails the run. The purge has
      // committed either way, so a lost record is logged with its counts.
      for (const [orgId, t] of tallies) {
        if (!t.sessions) continue;
        try {
          await this.audit?.record({
            orgId,
            action: 'session.manual_purge',
            actor: SYSTEM_ACTOR,
            target: { type: 'organization', id: orgId },
            detail: { ...t },
          });
        } catch (err) {
          log.error(
            `Manual sessions: could not audit the purge in ${orgId} ` +
              `(${JSON.stringify(t)}): ${(err as Error)?.message}`,
          );
        }
      }
      if (purged) log.info(`Manual sessions: ${purged} unkept session(s) purged`);
    }
    return { purged };
  }

  /** Claims one batch and purges the rows still unkept, with everything filed under them. */
  private batch(): Promise<{ claimed: number; purged: number; counts: Map<string, Tally> }> {
    const clock = this.now ? `($2::timestamptz AT TIME ZONE 'utc')` : NOW;
    const params: unknown[] = [this.graceMs];
    if (this.now) params.push(this.now().toISOString());
    return this.db.$transaction(
      async (tx: any) => {
        // Shared with other sweeps; turning a legal hold on takes it exclusively, so a hold
        // never lands in the middle of a batch that already claimed the organisation's rows.
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(${HOLD_LOCK})`);
        const claimed: { id: string }[] = await tx.$queryRawUnsafe(
          `SELECT s.id
             FROM "Session" s
            WHERE ${UNKEPT_MANUAL_SQL('s')}
              AND s.status <> 'running'
              AND s."endTime" < ${clock} - $1::bigint * interval '1 millisecond'
              AND NOT EXISTS (
                    SELECT 1 FROM "retention_settings" r
                     WHERE r."organization_id" = s.organization_id AND r."legal_hold")
            ORDER BY s."endTime"
            LIMIT ${BATCH}
            FOR UPDATE OF s SKIP LOCKED`,
          ...params,
        );
        const counts = new Map<string, Tally>();
        if (!claimed.length) return { claimed: 0, purged: 0, counts };

        // The keep test again, on the locked rows: only what this deletes loses its children.
        const gone: { id: string; organization_id: string }[] = await tx.$queryRawUnsafe(
          `DELETE FROM "Session" s
            WHERE s.id = ANY($1::text[]) AND ${UNKEPT_MANUAL_SQL('s')}
          RETURNING s.id, s.organization_id`,
          claimed.map((r) => r.id),
        );
        if (!gone.length) return { claimed: claimed.length, purged: 0, counts };
        // (organization, session) pairs, so the lookups use the indexes that lead with the
        // organisation, and another organisation's row that happens to share an id is not taken.
        const pairs = [gone.map((r) => r.organization_id), gone.map((r) => r.id)];
        const OF_GONE = `("organization_id", "session_id") IN
                           (SELECT o, s FROM unnest($1::text[], $2::text[]) AS g(o, s))`;
        const orgOf = new Map(gone.map((r) => [r.id, r.organization_id]));
        const tally = (org: string): Tally => {
          let t = counts.get(org);
          if (!t) {
            t = emptyTally();
            counts.set(org, t);
          }
          return t;
        };
        const add = (rows: { session_id: string; n: number }[], key: Count) => {
          for (const r of rows) tally(orgOf.get(r.session_id)!)[key] += r.n;
        };

        for (const [table, key] of CHILDREN) {
          add(
            await tx.$queryRawUnsafe(
              `WITH d AS (DELETE FROM "${table}" WHERE ${OF_GONE} RETURNING session_id)
               SELECT session_id, count(*)::int AS n FROM d GROUP BY session_id`,
              ...pairs,
            ),
            key,
          );
        }
        // The artifact sweep deletes the object before the row (and never one an app-library
        // entry references); this only makes them due.
        add(
          await tx.$queryRawUnsafe(
            `WITH u AS (UPDATE "artifacts" SET "expires_at" = ${NOW}
                         WHERE ${OF_GONE} RETURNING session_id)
             SELECT session_id, count(*)::int AS n FROM u GROUP BY session_id`,
            ...pairs,
          ),
          'artifactsExpired',
        );
        for (const r of gone) tally(r.organization_id).sessions++;
        return { claimed: claimed.length, purged: gone.length, counts };
      },
      // Waits behind a legal hold being turned on (the exclusive side of the lock).
      { timeout: 60_000, maxWait: 10_000 },
    );
  }
}
