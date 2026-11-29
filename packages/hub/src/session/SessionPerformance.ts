/**
 * Performance thresholds and trends of Appium sessions (docs/adr/0035, PERF-011 and PERF-012).
 *
 * A session's CPU and memory batches are rolled up into one `session_performance` row when its
 * last batch arrives (or, when that never comes, once its batches have gone quiet): count, sum,
 * peak and 95th percentile of each series. The same row carries the session's verdict against
 * `xenon:performanceThresholds`, written when the session starts so a Hub restart keeps it. Trends
 * read these rows, never the raw batches, so a month of trend is one row per session.
 *
 * A verdict flags the session; it never rewrites its result. The last batch arrives after the
 * session has ended and its result, failure filing and webhooks are committed. A test that must
 * fail on a limit asks `xenon: assertPerformance` while it runs.
 */
import { createLogger } from '@xenon/core';
import { Where, type RunFilter } from './RunHistory';
import { validPackageId } from '../apps/appIdentity';
import { JAVA_PACKAGE } from './SessionMetricsService';

const log = createLogger('session-performance');

/** The figures a limit may be put on: the sample fields of `GET /sessions/:id/metrics`. */
export const PERF_METRICS = ['appCpu', 'appMemMb', 'deviceCpu', 'deviceMemMb'] as const;
export type PerfMetric = (typeof PERF_METRICS)[number];
/** Over a session: its highest sample, its mean, its 95th percentile. */
export const PERF_STATS = ['max', 'avg', 'p95'] as const;
export type PerfStat = (typeof PERF_STATS)[number];

export type Thresholds = Partial<Record<PerfMetric, Partial<Record<PerfStat, number>>>>;

/** One limit and what the session's samples gave for it; `value` null when there were none. */
export interface PerfCheck {
  metric: PerfMetric;
  stat: PerfStat;
  limit: number;
  value: number | null;
  breached: boolean;
}

export type Verdict = 'passed' | 'breached' | 'no_data';
export type StoredVerdict = Verdict | 'none' | 'pending';

export interface SeriesStats {
  n: number;
  sum: number | null;
  peak: number | null;
  p95: number | null;
}
export type SessionStats = Record<PerfMetric, SeriesStats>;

export const THRESHOLDS_CAPABILITY = 'xenon:performanceThresholds';
/** How long a session's batches must have been quiet before the sweep rolls them up. */
export const QUIET_MS = 2 * 60_000;
const SWEEP_EVERY_MS = 60_000;
const SWEEP_BATCH = 50;
/** Batches older than this are never looked at by the sweep (the final batch handles most). */
const SWEEP_WINDOW_MS = 24 * 60 * 60_000;
const MAX_LIMIT: Record<PerfMetric, number> = {
  appCpu: 100,
  deviceCpu: 100,
  appMemMb: 1_048_576,
  deviceMemMb: 1_048_576,
};
const COLUMN: Record<PerfMetric, string> = {
  appCpu: 'app_cpu',
  appMemMb: 'app_mem',
  deviceCpu: 'device_cpu',
  deviceMemMb: 'device_mem',
};
const EMPTY: SeriesStats = { n: 0, sum: null, peak: null, p95: null };

/**
 * `xenon:performanceThresholds` (or an assertion's argument) read: an object of metric to a number
 * (its `max`) or to `{ max?, avg?, p95? }`. A string says what is wrong; undefined when absent.
 */
export function parseThresholds(value: unknown, name = THRESHOLDS_CAPABILITY): Thresholds | string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${name} must be an object such as { "appCpu": { "max": 80 }, "appMemMb": 400 }`;
  }
  const out: Thresholds = {};
  for (const [metric, limits] of Object.entries(value as Record<string, unknown>)) {
    if (!(PERF_METRICS as readonly string[]).includes(metric)) {
      return `${name}: ${metric.slice(0, 40)} is not one of ${PERF_METRICS.join(', ')}`;
    }
    const m = metric as PerfMetric;
    const asked: Record<string, unknown> =
      typeof limits === 'number'
        ? { max: limits }
        : limits && typeof limits === 'object' && !Array.isArray(limits)
          ? (limits as Record<string, unknown>)
          : { invalid: limits };
    const entry: Partial<Record<PerfStat, number>> = {};
    for (const [stat, limit] of Object.entries(asked)) {
      if (!(PERF_STATS as readonly string[]).includes(stat)) {
        return `${name}.${m}: give a number, or limits among ${PERF_STATS.join(', ')}`;
      }
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        return `${name}.${m}.${stat} must be a number above 0`;
      }
      if (limit > MAX_LIMIT[m]) {
        return `${name}.${m}.${stat} must be at most ${MAX_LIMIT[m]}`;
      }
      entry[stat as PerfStat] = limit;
    }
    if (Object.keys(entry).length === 0) return `${name}.${m} names no limit`;
    out[m] = entry;
  }
  if (Object.keys(out).length === 0) return `${name} names no limit`;
  return out;
}

/** The session's limits, from its capabilities; null when it asked for none. */
export function requestedThresholds(
  requested: Record<string, unknown>,
): Thresholds | string | null {
  const value = requested[THRESHOLDS_CAPABILITY];
  if (value === undefined) return null;
  if (requested['xenon:metrics'] === false) {
    return `${THRESHOLDS_CAPABILITY} needs the session's CPU and memory, which xenon:metrics false turns off`;
  }
  const parsed = parseThresholds(value);
  if (typeof parsed === 'string') return parsed;
  // Without a named app the Node follows whatever is in front (Android) or no app at all (iOS):
  // an app limit would judge other apps' figures, or none.
  if ((parsed.appCpu || parsed.appMemMb) && !namesItsApp(requested)) {
    return `${THRESHOLDS_CAPABILITY}: appCpu and appMemMb need the session's app, named by appium:appPackage (Android) or appium:bundleId (iOS)`;
  }
  return parsed;
}

/** The session names the app its figures are for, as the Node is told it (`metricsFor`). */
function namesItsApp(requested: Record<string, unknown>): boolean {
  const platform = String(
    requested.platformName ?? requested['appium:platformName'] ?? '',
  ).toLowerCase();
  const pkg = requested['appium:appPackage'];
  const bundle = requested['appium:bundleId'];
  const android = typeof pkg === 'string' && pkg.length <= 255 && JAVA_PACKAGE.test(pkg);
  const ios = typeof bundle === 'string' && validPackageId('ios', bundle);
  return platform === 'ios' ? ios : platform === 'android' ? android : android || ios;
}

const statValue = (s: SeriesStats, stat: PerfStat): number | null => {
  if (s.n === 0) return null;
  return stat === 'max' ? s.peak : stat === 'p95' ? s.p95 : s.sum === null ? null : s.sum / s.n;
};

/**
 * Every limit against the session's figures. Breached if any is over; else no data if a limit had
 * no samples to judge (an iPhone has no device memory figures, a session without its app none for it);
 * else passed. A value equal to its limit passes.
 */
export function evaluate(
  thresholds: Thresholds,
  stats: SessionStats,
): { verdict: Verdict; checks: PerfCheck[] } {
  const checks: PerfCheck[] = [];
  for (const metric of PERF_METRICS) {
    const limits = thresholds[metric];
    if (!limits) continue;
    for (const stat of PERF_STATS) {
      const limit = limits[stat];
      if (limit === undefined) continue;
      const exact = statValue(stats[metric] ?? EMPTY, stat);
      // Judged on the exact figure; rounded only to be shown.
      const value = exact === null ? null : Math.round(exact * 10) / 10;
      checks.push({ metric, stat, limit, value, breached: exact !== null && exact > limit });
    }
  }
  const verdict: Verdict = checks.some((c) => c.breached)
    ? 'breached'
    : checks.some((c) => c.value === null)
      ? 'no_data'
      : 'passed';
  return { verdict, checks };
}

/** "appCpu max 92.1 > 80" for each breached check. */
export function describeBreaches(checks: PerfCheck[]): string {
  return checks
    .filter((c) => c.breached)
    .map((c) => `${c.metric} ${c.stat} ${c.value} > ${c.limit}`)
    .join('; ');
}

/** What the session's metrics read carries about its limits. */
export interface PerformanceVerdictView {
  verdict: StoredVerdict;
  thresholds: Thresholds | null;
  checks: PerfCheck[];
  /** When the samples were last rolled up; null while the session is still sampled. */
  evaluatedAt: string | null;
}

export interface TrendSeries {
  /** Sample-weighted mean over every session in the group. */
  avg: number | null;
  /** The mean of the sessions' own 95th percentiles. */
  p95: number | null;
  /** The highest sample of any session in the group. */
  peak: number | null;
}

export interface TrendPoint {
  /** `YYYY-MM-DD` (UTC) by day, the build's name by build. */
  key: string;
  startedAt: string;
  sessions: number;
  /** Sessions whose verdict was `breached`. */
  overLimit: number;
  series: Record<PerfMetric, TrendSeries>;
}

export interface PerformanceTrends {
  by: 'day' | 'build';
  appId: string | null;
  platform: string | null;
  points: TrendPoint[];
  /** The apps and platforms the same filter has figures for, most sessions first. */
  apps: { appId: string; platform: string | null; sessions: number }[];
}

export const MAX_TREND_DAYS = 92;
export const MAX_TREND_BUILDS = 30;

export class SessionPerformance {
  private readonly db: any;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  /**
   * Every session with a batch received up to here has been looked at once it went quiet: a run
   * reads only the batches after it. A day back at start (Hub restarts lose nothing newer).
   */
  private coveredUpTo: Date;

  constructor(opts: { db: any; now?: () => number }) {
    this.db = opts.db;
    this.now = opts.now ?? Date.now;
    this.coveredUpTo = new Date(this.now() - SWEEP_WINDOW_MS);
  }

  /** At the session's start: its limits, judged when its samples are rolled up. */
  async expect(orgId: string, sessionId: string, thresholds: Thresholds): Promise<void> {
    await this.db.sessionPerformance.upsert({
      where: { sessionId },
      create: { sessionId, organizationId: orgId, thresholds, verdict: 'pending' },
      // A row the sweep made from early batches still gets its limits, judged at its roll-up.
      update: { thresholds, verdict: 'pending' },
    });
  }

  /** The session's limits, or null; only within its organisation. */
  async thresholdsOf(orgId: string, sessionId: string): Promise<Thresholds | null> {
    const row = await this.db.sessionPerformance.findFirst({
      where: { sessionId, organizationId: orgId },
      select: { thresholds: true },
    });
    return (row?.thresholds as Thresholds | null) ?? null;
  }

  /** Count, sum, peak and p95 of each series over every stored sample of the session. */
  async stats(
    orgId: string,
    sessionId: string,
  ): Promise<{
    samples: number;
    stats: SessionStats;
    appId: string | null;
    deviceId: string | null;
    receivedUpTo: Date | null;
  }> {
    const [row]: any[] = await this.db.$queryRaw`
      WITH e AS (
        SELECT (x->>'t')::float8 AS t,
               CASE WHEN jsonb_typeof(x->'deviceCpu') = 'number' THEN (x->>'deviceCpu')::float8 END AS device_cpu,
               CASE WHEN jsonb_typeof(x->'deviceMemMb') = 'number' THEN (x->>'deviceMemMb')::float8 END AS device_mem,
               CASE WHEN jsonb_typeof(x->'appCpu') = 'number' THEN (x->>'appCpu')::float8 END AS app_cpu,
               CASE WHEN jsonb_typeof(x->'appMemMb') = 'number' THEN (x->>'appMemMb')::float8 END AS app_mem,
               CASE WHEN jsonb_typeof(x->'app') = 'string' THEN x->>'app' END AS app
          FROM session_metric_batches b,
               jsonb_array_elements(CASE WHEN jsonb_typeof(b.samples) = 'array' THEN b.samples ELSE '[]'::jsonb END) x
         WHERE b.organization_id = ${orgId} AND b.session_id = ${sessionId}
      ),
      -- The app the app figures are for: the one sampled most (a session following the app in
      -- front may have sampled others now and then). Only its samples count as the app's.
      pick AS (
        SELECT app FROM e WHERE app IS NOT NULL
         GROUP BY app ORDER BY count(*) DESC, max(t) DESC LIMIT 1
      ),
      a AS (
        SELECT t, app_cpu, app_mem, app FROM e
         WHERE e.app IS NOT DISTINCT FROM (SELECT app FROM pick)
      )
      SELECT count(*)::int AS samples,
             count(device_cpu)::int AS device_cpu_n, sum(device_cpu) AS device_cpu_sum,
             max(device_cpu) AS device_cpu_peak,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY device_cpu) AS device_cpu_p95,
             count(device_mem)::int AS device_mem_n, sum(device_mem) AS device_mem_sum,
             max(device_mem) AS device_mem_peak,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY device_mem) AS device_mem_p95,
             (SELECT count(app_cpu)::int FROM a) AS app_cpu_n,
             (SELECT sum(app_cpu) FROM a) AS app_cpu_sum,
             (SELECT max(app_cpu) FROM a) AS app_cpu_peak,
             (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY app_cpu) FROM a) AS app_cpu_p95,
             (SELECT count(app_mem)::int FROM a) AS app_mem_n,
             (SELECT sum(app_mem) FROM a) AS app_mem_sum,
             (SELECT max(app_mem) FROM a) AS app_mem_peak,
             (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY app_mem) FROM a) AS app_mem_p95,
             (SELECT app FROM pick) AS app_id,
             (SELECT device_id FROM session_metric_batches
               WHERE organization_id = ${orgId} AND session_id = ${sessionId}
               ORDER BY first_at DESC LIMIT 1) AS device_id,
             (SELECT max(received_at) FROM session_metric_batches
               WHERE organization_id = ${orgId} AND session_id = ${sessionId}) AS received_up_to
        FROM e`;
    const series = (prefix: string): SeriesStats => ({
      n: Number(row?.[`${prefix}_n`] ?? 0),
      sum: numOrNull(row?.[`${prefix}_sum`]),
      peak: numOrNull(row?.[`${prefix}_peak`]),
      p95: numOrNull(row?.[`${prefix}_p95`]),
    });
    return {
      samples: Number(row?.samples ?? 0),
      stats: {
        appCpu: series('app_cpu'),
        appMemMb: series('app_mem'),
        deviceCpu: series('device_cpu'),
        deviceMemMb: series('device_mem'),
      },
      appId: row?.app_id ?? null,
      deviceId: row?.device_id ?? null,
      receivedUpTo: row?.received_up_to ?? null,
    };
  }

  /**
   * Rolls the session's batches up into its row and judges its limits. Called when its last batch
   * is stored, and by the sweep when the last never came. Idempotent: run again, it reads every
   * batch again.
   */
  async summarize(orgId: string, sessionId: string): Promise<StoredVerdict> {
    const [{ samples, stats, appId, deviceId, receivedUpTo }, existing, run] = await Promise.all([
      this.stats(orgId, sessionId),
      this.db.sessionPerformance.findFirst({
        where: { sessionId, organizationId: orgId },
        select: { thresholds: true },
      }),
      this.db.session.findFirst({
        where: { id: sessionId, organizationId: orgId },
        select: { devicePlatform: true },
      }),
    ]);
    const thresholds = (existing?.thresholds as Thresholds | null) ?? null;
    const judged = thresholds ? evaluate(thresholds, stats) : null;
    const fields = {
      deviceId,
      platform: run?.devicePlatform ? String(run.devicePlatform).toLowerCase() : null,
      appId,
      samples,
      verdict: judged?.verdict ?? 'none',
      checks: judged ? (judged.checks as any) : undefined,
      ...columnsOf(stats),
      // The newest batch rolled up, on the database's clock: the sweep compares the two.
      summarizedAt: receivedUpTo ?? new Date(this.now()),
    };
    await this.db.sessionPerformance.upsert({
      where: { sessionId },
      create: { sessionId, organizationId: orgId, ...fields },
      update: fields,
    });
    return fields.verdict as StoredVerdict;
  }

  /**
   * `xenon: assertPerformance`: the limits given (else the session's own) against what is stored
   * so far. Batches arrive every 10 s, so the newest seconds are not yet counted.
   */
  async assert(
    orgId: string,
    sessionId: string,
    given: Thresholds | null,
  ): Promise<{ verdict: Verdict; checks: PerfCheck[]; samples: number } | null> {
    const thresholds = given ?? (await this.thresholdsOf(orgId, sessionId));
    if (!thresholds) return null;
    const { samples, stats } = await this.stats(orgId, sessionId);
    return { ...evaluate(thresholds, stats), samples };
  }

  /** The verdict part of a session's metrics read; null when it has no row. */
  async verdictOf(orgId: string, sessionId: string): Promise<PerformanceVerdictView | null> {
    const row = await this.db.sessionPerformance.findFirst({
      where: { sessionId, organizationId: orgId },
      select: { verdict: true, thresholds: true, checks: true, summarizedAt: true },
    });
    if (!row) return null;
    return {
      verdict: row.verdict as StoredVerdict,
      thresholds: (row.thresholds as Thresholds | null) ?? null,
      checks: Array.isArray(row.checks) ? (row.checks as PerfCheck[]) : [],
      evaluatedAt: row.summarizedAt ? row.summarizedAt.toISOString() : null,
    };
  }

  /**
   * Sessions whose last batch never came (a Node that died, a lost connection): rolled up once
   * their batches have been quiet for `QUIET_MS`, and again if more arrive later. Sessions with
   * limits that ended with no batch at all are judged `no_data`. Bounded per run.
   */
  async sweep(): Promise<number> {
    // `received_at` is stamped by Postgres, so batches are judged quiet on its clock: a Hub whose
    // clock runs ahead would otherwise cover batches not yet stored. `endTime` is the Hub's.
    const [{ db_now: dbNow }]: { db_now: Date }[] = await this.db.$queryRaw`SELECT now() AS db_now`;
    const skew = dbNow.getTime() - Date.now();
    const quiet = new Date(this.now() + skew - QUIET_MS);
    const ended = new Date(this.now() - QUIET_MS);
    const window = new Date(
      Math.max(this.coveredUpTo.getTime(), this.now() + skew - SWEEP_WINDOW_MS),
    );
    // Only sessions with a batch since the last complete run, each read through its own index.
    const stale: { org: string; sid: string }[] = await this.db.$queryRaw`
      WITH recent AS (
        SELECT DISTINCT organization_id, session_id FROM session_metric_batches
         WHERE received_at > ${window}
      )
      SELECT r.organization_id AS org, r.session_id AS sid
        FROM recent r
        LEFT JOIN session_performance p ON p.session_id = r.session_id
       CROSS JOIN LATERAL (
         SELECT max(b.received_at) AS last,
                sum(CASE WHEN jsonb_typeof(b.samples) = 'array'
                         THEN jsonb_array_length(b.samples) ELSE 0 END) AS n
           FROM session_metric_batches b
          WHERE b.organization_id = r.organization_id AND b.session_id = r.session_id
       ) s
       WHERE s.last < ${quiet}
         AND (p.summarized_at IS NULL OR s.last > p.summarized_at
              -- A batch stored alongside the last one, after its roll-up read: more samples now.
              OR s.n > p.samples)
       ORDER BY s.last
       LIMIT ${SWEEP_BATCH}`;
    let done = 0;
    let failed = false;
    for (const s of stale) {
      // One session that fails is logged and left for the next run, never blocking the rest.
      try {
        await this.summarize(s.org, s.sid);
        done += 1;
      } catch (err: any) {
        failed = true;
        log.warn(`performance of ${s.sid} not rolled up: ${err?.message ?? err}`);
      }
    }
    // A complete run has seen every session quiet by `quiet`; newer ones stay in the window.
    if (!failed && stale.length < SWEEP_BATCH) this.coveredUpTo = quiet;
    const silent: { org: string; sid: string; thresholds: Thresholds }[] = await this.db.$queryRaw`
      SELECT p.organization_id AS org, p.session_id AS sid, p.thresholds
        FROM session_performance p
        JOIN "Session" s ON s.id = p.session_id AND s.organization_id = p.organization_id
       WHERE p.verdict = 'pending' AND s."endTime" IS NOT NULL AND s."endTime" < ${ended}
         AND NOT EXISTS (SELECT 1 FROM session_metric_batches b
                          WHERE b.organization_id = p.organization_id AND b.session_id = p.session_id)
       LIMIT ${SWEEP_BATCH}`;
    for (const s of silent) {
      const judged = evaluate(s.thresholds ?? {}, emptyStats());
      try {
        await this.db.sessionPerformance.updateMany({
          where: { sessionId: s.sid, organizationId: s.org, verdict: 'pending' },
          data: { verdict: judged.verdict, checks: judged.checks as any, summarizedAt: new Date() },
        });
        done += 1;
      } catch (err: any) {
        log.warn(`performance of ${s.sid} not judged: ${err?.message ?? err}`);
      }
    }
    return done;
  }

  /**
   * CPU and memory across sessions, per UTC day or per build, from the rolled-up rows: the run
   * filter (with the caller's team scope) on `Session`, and optionally one app and platform. A
   * trend means something only for one app on one kind of phone, so the answer lists those too.
   */
  async trends(
    orgId: string,
    filter: RunFilter,
    opts: { by: 'day' | 'build'; appId?: string; platform?: string },
  ): Promise<PerformanceTrends> {
    const base = () =>
      new Where(orgId)
        .filter(filter)
        .add('p.organization_id = s.organization_id')
        .add('p.summarized_at IS NOT NULL')
        .add('p.samples > 0');
    const where = base();
    if (opts.appId) where.add('p.app_id = ?', opts.appId);
    if (opts.platform) where.add('p.platform = ?', opts.platform);
    const from = `FROM session_performance p
      JOIN "Session" s ON s.id = p.session_id
      LEFT JOIN "Build" b ON b.id = s.build_id AND b.organization_id = s.organization_id`;
    const aggregates = PERF_METRICS.map((m) => {
      const c = COLUMN[m];
      return `sum(p.${c}_sum) / nullif(sum(p.${c}_n), 0) AS ${c}_avg,
              avg(p.${c}_p95) AS ${c}_p95, max(p.${c}_peak) AS ${c}_peak`;
    }).join(',\n');
    const common = `min(s."startTime") AS started, count(*)::int AS sessions,
      count(*) FILTER (WHERE p.verdict = 'breached')::int AS over_limit, ${aggregates}`;
    let rows: any[];
    if (opts.by === 'day') {
      rows = await this.db.$queryRawUnsafe(
        `SELECT to_char(date_trunc('day', s."startTime" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS key,
                ${common}
           ${from}
          WHERE ${where.sql}
          GROUP BY 1 ORDER BY 1`,
        ...where.params,
      );
    } else {
      where.add('b.name IS NOT NULL');
      rows = await this.db.$queryRawUnsafe(
        `SELECT b.name AS key, ${common}
           ${from}
          WHERE ${where.sql}
          GROUP BY b.id, b.name
          ORDER BY min(s."startTime") DESC, b.name DESC
          LIMIT ${MAX_TREND_BUILDS}`,
        ...where.params,
      );
      rows.reverse();
    }
    const appsWhere = base().add('p.app_id IS NOT NULL');
    const apps: any[] = await this.db.$queryRawUnsafe(
      `SELECT p.app_id, p.platform, count(*)::int AS sessions
         ${from}
        WHERE ${appsWhere.sql}
        GROUP BY p.app_id, p.platform
        ORDER BY count(*) DESC, p.app_id
        LIMIT 20`,
      ...appsWhere.params,
    );
    return {
      by: opts.by,
      appId: opts.appId ?? null,
      platform: opts.platform ?? null,
      points: rows.map((r) => ({
        key: String(r.key),
        startedAt: new Date(r.started).toISOString(),
        sessions: r.sessions,
        overLimit: r.over_limit,
        series: Object.fromEntries(
          PERF_METRICS.map((m) => {
            const c = COLUMN[m];
            return [
              m,
              {
                avg: round1(r[`${c}_avg`]),
                p95: round1(r[`${c}_p95`]),
                peak: round1(r[`${c}_peak`]),
              },
            ];
          }),
        ) as Record<PerfMetric, TrendSeries>,
      })),
      apps: apps.map((a) => ({
        appId: a.app_id,
        platform: a.platform ?? null,
        sessions: a.sessions,
      })),
    };
  }

  start(): void {
    if (this.timer) return;
    const run = () =>
      this.sweep().catch((err) => log.warn(`performance sweep failed: ${err.message}`));
    this.timer = setInterval(run, SWEEP_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round1(v: unknown): number | null {
  const n = numOrNull(v);
  return n === null ? null : Math.round(n * 10) / 10;
}

export function emptyStats(): SessionStats {
  return { appCpu: EMPTY, appMemMb: EMPTY, deviceCpu: EMPTY, deviceMemMb: EMPTY };
}

function columnsOf(stats: SessionStats) {
  const out: Record<string, number | null> = {};
  const camel: Record<PerfMetric, string> = {
    appCpu: 'appCpu',
    appMemMb: 'appMem',
    deviceCpu: 'deviceCpu',
    deviceMemMb: 'deviceMem',
  };
  for (const m of PERF_METRICS) {
    const s = stats[m];
    out[`${camel[m]}N`] = s.n;
    out[`${camel[m]}Sum`] = s.sum;
    out[`${camel[m]}Peak`] = s.peak;
    out[`${camel[m]}P95`] = s.p95;
  }
  return out;
}
