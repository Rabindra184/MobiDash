/**
 * Test cases made from sessions (docs/superpowers/specs/2026-12-06-test-case-results-design.md):
 * which attempt a session or window belongs to, and the verdict worked out from its links when no
 * report has given one.
 *
 * Locking: every test case key (organisation, build or else session, test id, variant) is an
 * advisory lock, and grouping and settling happen only under it. A transaction takes all the keys
 * it needs in one sorted statement, after any `Session` or link row locks and before it writes a
 * test case, so two of them never wait on each other's keys. Settling is a later statement than
 * the lock, so it reads every change committed by whoever held the key before.
 * Hence a caller calls `linkSession` or `sessionEnded` at most once per transaction: a second lock
 * statement could deadlock against `openWindow`'s sorted keys.
 */
import { randomUUID } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { DEFAULT_ORG_ID, type Principal } from '../auth/principal';
import { STATUS_BUCKETS } from '../session/RunHistory';
import { buildColumnsOf, defaultVariant, type BuildInfo, type TestRef } from './identity';
import type { ReportedTest } from './junit';
import { wellFormed } from './text';

const log = createLogger('TestCaseService');

/** Windows one session may open; a suite looping on `startTest` stops here. */
export const MAX_WINDOWS_PER_SESSION = 200;

/**
 * Test cases one build may hold, a soft bound (counted under the test key, not the build): a
 * report that would pass it is refused whole, a window past it refused, and a session's link or
 * a `not_run` past it skipped with a log line.
 */
export const MAX_TEST_CASES_PER_BUILD = 20_000;

/** Ambiguous test ids a report answer names; `ambiguousCount` says how many there were. */
export const MAX_AMBIGUOUS_NAMED = 50;

/** How long a test-case step on a session's own path waits for a lock before giving up. */
export const TEST_CASE_LOCK_TIMEOUT = '2s';

/** Within this of a reported start (or the test's duration, if longer) an attempt is the same run. */
const MATCH_WINDOW_MS = 60_000;

/** Times a report is tried again when a variant it resolved changed before its locks. */
const REPORT_ROUNDS = 3;

export type ReportInput = {
  format: 'junit' | 'json';
  sha256: string;
  /** The upload's variant (`?variant=`), for tests that name none. */
  variant: string | null;
  tests: Array<ReportedTest & { variant?: string | null }>;
};

/**
 * What a report stored. `ambiguous`, present only when there were some: the test ids (at most
 * `MAX_AMBIGUOUS_NAMED`, each once) left out because they have several variants in the build and
 * none was named; nothing of theirs is stored, and `stored` does not count them.
 */
export type ReportResult = {
  stored: number;
  matched: number;
  created: number;
  repeated: boolean;
  ambiguous?: string[];
  /** How many tests were left out (`ambiguous` names at most `MAX_AMBIGUOUS_NAMED` of them). */
  ambiguousCount?: number;
};

/**
 * A report refused whole, nothing stored: the build's bound (`too_many`), or variants that kept
 * changing under it (`busy`, try again).
 */
export class ReportRefused extends Error {
  constructor(readonly code: 'too_many' | 'busy') {
    super(code);
    this.name = 'ReportRefused';
  }
}

/** A new attempt would take the build past its bound; thrown before anything is written. */
class BuildFull extends Error {}

/**
 * A variant resolved before the locks differed once they were held: the round is rolled back and
 * run again (a few times, then refused `busy`). The re-read narrows the gap, it does not close it:
 * a variant a session adds after the re-read is as if added after the report.
 */
class VariantsMoved extends Error {}

type Attempt = {
  id: string;
  testId: string;
  variant: string;
  attempt: number;
  startedAt: Date;
  reportId: string | null;
};

type Assignment = {
  test: ReportInput['tests'][number];
  variant: string;
  /** The attempt it sets, or none: a new attempt. */
  row: Attempt | null;
  attempt?: number;
};

type Verdict = { status: 'passed' | 'failed' | 'skipped'; message: string | null };
type Tx = any;
type SessionRow = {
  status: string;
  origin: string;
  buildId: string | null;
  platform: string | null;
};

/** A build's id as SessionHistory writes it: per organisation, the default one unprefixed. */
export function buildIdFor(orgId: string, buildName: string): string {
  return orgId === DEFAULT_ORG_ID ? `build:${buildName}` : `build@${orgId}:${buildName}`;
}

/**
 * The test case key; with no build, the session stands in for it so the case stands alone.
 * Exported for tests that hold a key from another connection.
 */
export function testCaseKey(orgId: string, scope: string, testId: string, variant: string): string {
  return [orgId, scope, testId, variant].join('\u001f');
}
const keyOf = testCaseKey;

/** A timestamp parameter for the `TIMESTAMP(3)` columns, which hold UTC. */
const AT = (n: number) => `($${n}::timestamptz AT TIME ZONE 'utc')`;
const NOW = `(now() AT TIME ZONE 'utc')`;

const statusList = (bucket: keyof typeof STATUS_BUCKETS) =>
  STATUS_BUCKETS[bucket].map((s) => `'${s}'`).join(', ');

export class TestCaseService {
  private readonly db: any;
  private readonly audit?: AuditSink;
  private readonly maxPerBuild: number;

  constructor(deps: { db: any; audit?: AuditSink; maxTestCasesPerBuild?: number }) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.maxPerBuild = deps.maxTestCasesPerBuild ?? MAX_TEST_CASES_PER_BUILD;
  }

  /**
   * A report this build already holds (the same bytes, by SHA-256): what it stored, answered
   * without reading it again; null when it is new. A repeat is audited like an upload.
   */
  async repeatOf(
    p: Principal,
    buildName: string,
    format: ReportInput['format'],
    sha256: string,
  ): Promise<ReportResult | null> {
    const found = await this.storedReport(this.db, p.orgId, buildIdFor(p.orgId, buildName), sha256);
    if (found) await this.auditReport(p, buildName, format, found);
    return found;
  }

  /**
   * Stores a report's verdicts on the build's attempts, in one transaction: the build row is
   * created if need be and locked, then every test key the report touches, in one statement.
   * A test with several variants in the build and none named is left out and named in
   * `ambiguous`; the rest are stored. Refused whole (`ReportRefused`), nothing stored, for the
   * build's bound. A report never changes a `Session` row.
   */
  async report(p: Principal, buildName: string, given: ReportInput): Promise<ReportResult> {
    const buildId = buildIdFor(p.orgId, buildName);
    const input = {
      ...given,
      variant: wellFormed(given.variant),
      tests: given.tests.map(storable),
    };
    for (let round = 1; ; round++) {
      try {
        const result: ReportResult = await this.db.$transaction(
          (tx: Tx) => this.storeReport(tx, p, buildName, buildId, input),
          { maxWait: 10_000, timeout: 60_000 },
        );
        await this.auditReport(p, buildName, input.format, result);
        return result;
      } catch (err) {
        if (err instanceof VariantsMoved && round < REPORT_ROUNDS) continue;
        const refused = err instanceof VariantsMoved ? new ReportRefused('busy') : err;
        if (refused instanceof ReportRefused) {
          await this.audit?.record({
            orgId: p.orgId,
            action: 'build.report',
            target: { type: 'build', id: buildName },
            outcome: 'failure',
            reason: refused.code,
            detail: { format: input.format, tests: input.tests.length },
          });
        }
        throw refused;
      }
    }
  }

  /** Merges what a build says about its source: a field given replaces, one not given is kept. */
  async setBuildInfo(p: Principal, buildName: string, info: BuildInfo): Promise<BuildInfo> {
    const buildId = buildIdFor(p.orgId, buildName);
    const row = await this.db.$transaction(async (tx: Tx) => {
      await this.lockBuild(tx, p.orgId, buildId, buildName);
      const data = buildColumnsOf(info);
      if (Object.keys(data).length > 0) await tx.build.update({ where: { id: buildId }, data });
      return tx.build.findUnique({
        where: { id: buildId },
        select: {
          commitSha: true,
          branch: true,
          pullRequest: true,
          repository: true,
          runUrl: true,
          ciProvider: true,
        },
      });
    });
    // The values themselves (a run URL above all) stay out of the audit trail.
    await this.audit?.record({
      orgId: p.orgId,
      action: 'build.info',
      target: { type: 'build', id: buildName },
      detail: { fields: Object.keys(info).length },
    });
    const stored: BuildInfo = {
      ...(row.commitSha !== null && { commit: row.commitSha }),
      ...(row.branch !== null && { branch: row.branch }),
      ...(row.pullRequest !== null && { pullRequest: row.pullRequest }),
      ...(row.repository !== null && { repository: row.repository }),
      ...(row.runUrl !== null && { runUrl: row.runUrl }),
      ...(row.ciProvider !== null && { provider: row.ciProvider }),
    };
    return stored;
  }

  private async storeReport(
    tx: Tx,
    p: Principal,
    buildName: string,
    buildId: string,
    input: ReportInput,
  ): Promise<ReportResult> {
    const orgId = p.orgId;
    await this.lockBuild(tx, orgId, buildId, buildName);
    // Under the build's lock: the same bytes uploaded at the same time were committed first.
    const repeat = await this.storedReport(tx, orgId, buildId, input.sha256);
    if (repeat) return repeat;

    // Only tests naming no variant, in an upload naming none, take the build's own.
    const unnamed = [
      ...new Set(
        input.tests.filter((t) => !t.variant && input.variant === null).map((t) => t.testCase),
      ),
    ];
    const resolved = resolveVariants(input, await this.variantsOf(tx, orgId, buildId, unnamed));
    const kept = input.tests.flatMap((test, i) =>
      resolved[i] === null ? [] : [{ test, variant: resolved[i] as string }],
    );
    const allAmbiguous = [
      ...new Set(input.tests.filter((_t, i) => resolved[i] === null).map((t) => t.testCase)),
    ];
    const ambiguous = allAmbiguous.slice(0, MAX_AMBIGUOUS_NAMED);
    await this.lock(tx, [
      ...new Set(kept.map((k) => keyOf(orgId, buildId, k.test.testCase, k.variant))),
    ]);
    if (unnamed.length > 0) {
      // A session may have added a variant between that read and the locks, making a test
      // ambiguous (or taking one it would have joined): the round starts again.
      const again = resolveVariants(input, await this.variantsOf(tx, orgId, buildId, unnamed));
      if (again.some((v, i) => v !== resolved[i])) throw new VariantsMoved();
    }
    const tests = kept.map((k) => k.test);
    const variants = kept.map((k) => k.variant);
    const testIds = [...new Set(tests.map((t) => t.testCase))];

    const rows: Attempt[] = await tx.$queryRawUnsafe(
      `SELECT id, test_id AS "testId", variant, attempt, started_at AS "startedAt",
              report_id AS "reportId"
         FROM test_cases
        WHERE organization_id = $1 AND build_id = $2 AND test_id = ANY($3::text[])
        ORDER BY attempt`,
      orgId,
      buildId,
      testIds,
    );
    const { updates, creates } = planReport(tests, variants, rows);
    if (creates.length > 0) {
      const total = await this.countOf(tx, orgId, buildId);
      if (total + creates.length > this.maxPerBuild) throw new ReportRefused('too_many');
    }

    const reportId = randomUUID();
    const stored = updates.length + creates.length;
    await tx.$executeRawUnsafe(
      `INSERT INTO test_reports (id, organization_id, build_id, sha256, format, variant, tests,
                                 created_by_type, created_by_id, ambiguous, ambiguous_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11)`,
      reportId,
      orgId,
      buildId,
      input.sha256,
      input.format,
      input.variant ?? '',
      stored,
      p.actor.type,
      p.actor.id,
      ambiguous,
      allAmbiguous.length,
    );
    if (updates.length > 0) {
      // The report's verdict wins; a failure it gives without text keeps the session's text.
      await tx.$executeRawUnsafe(
        `UPDATE test_cases tc
            SET status = u.status, source = 'report', report_id = $3,
                duration_ms = COALESCE(u.duration_ms, tc.duration_ms),
                failure_message = CASE WHEN u.status = 'failed'
                                       THEN COALESCE(u.message, tc.failure_message) END,
                suite = COALESCE(tc.suite, u.suite),
                ended_at = COALESCE(tc.ended_at, ${NOW})
           FROM jsonb_to_recordset($4::jsonb)
                  AS u(id text, status text, duration_ms int, message text, suite text)
          WHERE tc.id = u.id AND tc.organization_id = $1 AND tc.build_id = $2`,
        orgId,
        buildId,
        reportId,
        JSON.stringify(
          updates.map((a) => ({
            id: a.row!.id,
            status: a.test.status,
            duration_ms: a.test.durationMs,
            message: a.test.message,
            suite: a.test.suite,
          })),
        ),
      );
    }
    if (creates.length > 0) {
      const now = new Date().toISOString();
      await tx.$executeRawUnsafe(
        `INSERT INTO test_cases (id, organization_id, build_id, suite, test_id, variant, attempt,
                                 status, source, started_at, ended_at, duration_ms,
                                 failure_message, report_id)
         SELECT u.id, $1, $2, u.suite, u.test_id, u.variant, u.attempt, u.status, 'report',
                u.started_at AT TIME ZONE 'utc',
                (u.started_at + COALESCE(u.duration_ms, 0) * interval '1 millisecond')
                  AT TIME ZONE 'utc',
                u.duration_ms, u.message, $3
           FROM jsonb_to_recordset($4::jsonb)
                  AS u(id text, suite text, test_id text, variant text, attempt int, status text,
                       started_at timestamptz, duration_ms int, message text)`,
        orgId,
        buildId,
        reportId,
        JSON.stringify(
          creates.map((a) => ({
            id: randomUUID(),
            suite: a.test.suite,
            test_id: a.test.testCase,
            variant: a.variant,
            attempt: a.attempt,
            status: a.test.status,
            started_at: (a.test.startedAt ?? a.test.inheritedStartedAt)?.toISOString() ?? now,
            duration_ms: a.test.durationMs,
            message: a.test.status === 'failed' ? a.test.message : null,
          })),
        ),
      );
    }
    return {
      stored,
      matched: updates.length,
      created: creates.length,
      repeated: false,
      ...(ambiguous.length > 0 && { ambiguous, ambiguousCount: allAmbiguous.length }),
    };
  }

  /** How many test cases the build holds. */
  private async countOf(tx: Tx, orgId: string, buildId: string): Promise<number> {
    const [{ total }]: Array<{ total: number }> = await tx.$queryRawUnsafe(
      `SELECT count(*)::int AS total FROM test_cases WHERE organization_id = $1 AND build_id = $2`,
      orgId,
      buildId,
    );
    return total;
  }

  /** Creates the build if it is new, then locks its row against other reports and info. */
  private async lockBuild(
    tx: Tx,
    orgId: string,
    buildId: string,
    buildName: string,
  ): Promise<void> {
    await tx.$executeRawUnsafe(
      `INSERT INTO "Build" (id, name, organization_id, "updatedAt") VALUES ($1, $2, $3, ${NOW})
       ON CONFLICT (id) DO NOTHING`,
      buildId,
      buildName,
      orgId,
    );
    // Not FOR UPDATE: a session adding an attempt holds its test key, then its insert's foreign
    // key takes KEY SHARE on this row. FOR UPDATE would wait on that while the session waits on
    // a key this report holds; NO KEY UPDATE still serialises reports and build information.
    await tx.$queryRawUnsafe(
      `SELECT 1 FROM "Build" WHERE id = $1 AND organization_id = $2 FOR NO KEY UPDATE`,
      buildId,
      orgId,
    );
  }

  /**
   * A stored report's counts, recounted from the test cases it still holds: those inserted with
   * it (its own transaction's time) were created, the rest matched.
   */
  private async storedReport(
    q: any,
    orgId: string,
    buildId: string,
    sha256: string,
  ): Promise<ReportResult | null> {
    const rows: Array<{
      tests: number;
      total: number;
      created: number;
      ambiguous: string[];
      ambiguousCount: number;
    }> = await q.$queryRawUnsafe(
      `SELECT r.tests, r.ambiguous, r.ambiguous_count AS "ambiguousCount", count(tc.id)::int AS total,
                (count(tc.id) FILTER (WHERE tc.created_at = r.created_at))::int AS created
           FROM test_reports r
           LEFT JOIN test_cases tc ON tc.report_id = r.id AND tc.organization_id = r.organization_id
          WHERE r.organization_id = $1 AND r.build_id = $2 AND r.sha256 = $3
          GROUP BY r.id, r.tests, r.ambiguous, r.ambiguous_count`,
      orgId,
      buildId,
      sha256,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      stored: row.tests,
      matched: row.total - row.created,
      created: row.created,
      repeated: true,
      ...(row.ambiguous?.length > 0 && {
        ambiguous: row.ambiguous,
        ambiguousCount: Math.max(row.ambiguousCount, row.ambiguous.length),
      }),
    };
  }

  /** The variants each of these test ids already has in the build. */
  private async variantsOf(
    tx: Tx,
    orgId: string,
    buildId: string,
    testIds: string[],
  ): Promise<Map<string, string[]>> {
    if (testIds.length === 0) return new Map();
    const rows: Array<{ testId: string; variants: string[] }> = await tx.$queryRawUnsafe(
      `SELECT test_id AS "testId", array_agg(DISTINCT variant ORDER BY variant) AS variants
         FROM test_cases
        WHERE organization_id = $1 AND build_id = $2 AND test_id = ANY($3::text[])
        GROUP BY test_id`,
      orgId,
      buildId,
      testIds,
    );
    return new Map(rows.map((r) => [r.testId, r.variants]));
  }

  private async auditReport(
    p: Principal,
    buildName: string,
    format: ReportInput['format'],
    result: ReportResult,
  ): Promise<void> {
    await this.audit?.record({
      orgId: p.orgId,
      action: 'build.report',
      target: { type: 'build', id: buildName },
      // Counts only: the ambiguous ids are test names, kept out of the trail like failure text.
      detail: {
        format,
        stored: result.stored,
        matched: result.matched,
        created: result.created,
        repeated: result.repeated,
        ...(result.ambiguous && {
          ambiguous: result.ambiguous.length,
          ambiguousCount: result.ambiguousCount ?? result.ambiguous.length,
        }),
      },
    });
  }

  /**
   * Links a whole session to its test case, inside the transaction that writes the session. Null
   * when it was skipped: a new attempt would take the build past its bound (logged; nothing was
   * written, so the caller's other work in the transaction stands).
   */
  async linkSession(
    tx: Tx,
    at: { orgId: string; sessionId: string; buildId: string | null; platform: string | null },
    ref: TestRef,
  ): Promise<{ testCaseId: string } | null> {
    const variant = await this.lockVariant(tx, at.orgId, at.buildId, at.sessionId, ref, {
      platform: at.platform,
    });
    try {
      return await this.attach(tx, { ...at, ref, variant, fromAt: null, startedAt: new Date() });
    } catch (err) {
      if (!(err instanceof BuildFull)) throw err;
      log.warn(
        `Session ${at.sessionId}: its test case was not recorded: the build holds ${this.maxPerBuild} test cases`,
      );
      return null;
    }
  }

  /**
   * The variant a link takes, its key locked in one statement with `alsoLock`: the one the test
   * names; else, in a build, a running attempt of the same test id, the session's own platform's
   * first, then the only other one running (the second phone of a test, on another platform);
   * else its platform's. Candidates are read before the lock and again under it, and only a key
   * held is used: one that started running in between is as if it started after.
   */
  private async lockVariant(
    tx: Tx,
    orgId: string,
    buildId: string | null,
    sessionId: string,
    ref: TestRef,
    o: { platform: string | null; alsoLock?: string[]; own?: string },
  ): Promise<string> {
    const own = o.own ?? defaultVariant(o.platform);
    const alsoLock = o.alsoLock ?? [];
    if (ref.variant !== null || buildId === null) {
      const variant = ref.variant ?? own;
      await this.lock(tx, [...alsoLock, keyOf(orgId, buildId ?? sessionId, ref.testCase, variant)]);
      return variant;
    }
    const seen = await this.runningVariants(tx, orgId, buildId, ref.testCase);
    const candidates = [own, ...seen.filter((v) => v !== own)];
    await this.lock(tx, [
      ...alsoLock,
      ...candidates.map((v) => keyOf(orgId, buildId, ref.testCase, v)),
    ]);
    const running = (await this.runningVariants(tx, orgId, buildId, ref.testCase)).filter((v) =>
      candidates.includes(v),
    );
    if (running.includes(own)) return own;
    return running.length === 1 ? running[0] : own;
  }

  /** The variants of a test id in a build whose newest attempt is running. */
  private async runningVariants(
    tx: Tx,
    orgId: string,
    buildId: string,
    testId: string,
  ): Promise<string[]> {
    const rows: Array<{ variant: string }> = await tx.$queryRawUnsafe(
      `SELECT variant FROM (
         SELECT DISTINCT ON (variant) variant, status
           FROM test_cases
          WHERE organization_id = $1 AND build_id = $2 AND test_id = $3
          ORDER BY variant, attempt DESC
       ) AS newest
        WHERE status = 'running'
        ORDER BY variant`,
      orgId,
      buildId,
      testId,
    );
    return rows.map((r) => r.variant);
  }

  /** Opens a window on a running test session (`startTest`), closing the open one first. */
  async openWindow(
    orgId: string,
    sessionId: string,
    ref: TestRef,
    now: Date = new Date(),
  ): Promise<
    { testCaseId: string } | { refused: 'too_many' | 'unknown_session' | 'manual' | 'not_running' }
  > {
    try {
      return await this.openWindowTx(orgId, sessionId, ref, now);
    } catch (err) {
      // Thrown inside, so the open window it closed is rolled back with it.
      if (err instanceof BuildFull) return { refused: 'too_many' };
      throw err;
    }
  }

  private openWindowTx(
    orgId: string,
    sessionId: string,
    ref: TestRef,
    now: Date,
  ): Promise<
    { testCaseId: string } | { refused: 'too_many' | 'unknown_session' | 'manual' | 'not_running' }
  > {
    return this.db.$transaction(async (tx: Tx) => {
      const session = await this.lockSession(tx, orgId, sessionId);
      if (!session) return { refused: 'unknown_session' as const };
      if (session.origin === 'manual') return { refused: 'manual' as const };
      // Read under the row lock: an end that committed while this waited is seen here.
      if (!(STATUS_BUCKETS.running as readonly string[]).includes(session.status))
        return { refused: 'not_running' as const };
      const windows = await tx.testCaseSession.count({
        where: { organizationId: orgId, sessionId, fromAt: { not: null } },
      });
      if (windows >= MAX_WINDOWS_PER_SESSION) return { refused: 'too_many' as const };

      const closed = await this.closeOpenWindow(tx, orgId, sessionId, 'unknown', now);
      const previous = closed ? await this.casesOf(tx, orgId, sessionId, closed) : [];
      const variant = await this.lockVariant(tx, orgId, session.buildId, sessionId, ref, {
        platform: session.platform,
        alsoLock: this.keysOf(orgId, sessionId, previous),
      });
      if (closed) await this.settle(tx, orgId, [closed], now);
      return this.attach(tx, {
        orgId,
        sessionId,
        buildId: session.buildId,
        ref,
        variant,
        fromAt: now,
        startedAt: now,
      });
    });
  }

  /** Closes the session's open window (`endTest`, or null for none given); null if none is open. */
  async closeWindow(
    orgId: string,
    sessionId: string,
    verdict: Verdict | null,
    now: Date = new Date(),
  ): Promise<{ testCaseId: string; failed: boolean } | null> {
    return this.db.$transaction(async (tx: Tx) => {
      if (!(await this.lockSession(tx, orgId, sessionId))) return null;
      const status = verdict?.status ?? 'unknown';
      const testCaseId = await this.closeOpenWindow(tx, orgId, sessionId, status, now);
      if (!testCaseId) return null;
      await this.lock(
        tx,
        this.keysOf(orgId, sessionId, await this.casesOf(tx, orgId, sessionId, testCaseId)),
      );
      if (status === 'failed' && verdict?.message) {
        // The first failure says what went wrong; a later one on another device does not replace it.
        await tx.$executeRawUnsafe(
          `UPDATE test_cases SET failure_message = COALESCE(failure_message, $3)
            WHERE id = $1 AND organization_id = $2 AND source <> 'report'`,
          testCaseId,
          orgId,
          verdict.message,
        );
      }
      await this.settle(tx, orgId, [testCaseId], now);
      return { testCaseId, failed: status === 'failed' };
    });
  }

  /**
   * Called inside the transaction that closed the session's row: closes an open window and
   * settles every test case the session is linked to. A window open when the session failed
   * failed with it; otherwise it has no verdict, never a pass.
   */
  async sessionEnded(
    tx: Tx,
    orgId: string,
    sessionId: string,
    result: 'success' | 'failed',
    now: Date,
  ): Promise<void> {
    await this.closeOpenWindow(
      tx,
      orgId,
      sessionId,
      result === 'failed' ? 'failed' : 'unknown',
      now,
    );
    const linked = await this.casesOf(tx, orgId, sessionId);
    if (linked.length === 0) return;
    await this.lock(tx, this.keysOf(orgId, sessionId, linked));
    await this.settle(
      tx,
      orgId,
      linked.map((c) => c.id),
      now,
    );
  }

  /**
   * A test that asked for a device and never got one: an attempt with no link. Nothing when the
   * build's newest attempt of the test is still running, or ended after the request began
   * waiting (`waitingSince`): the request was part of that attempt (the second phone of a test,
   * a group's other member), and an attempt above a running one would make its next joiner start
   * another. Nothing without a build either: such a row could never be read or bounded. A test
   * key held past `TEST_CASE_LOCK_TIMEOUT` throws (55P03): this runs where a request settles,
   * which must not stall on a test, and the caller logs it and writes nothing.
   */
  async notRun(
    orgId: string,
    buildName: string | null,
    platform: string | null,
    ref: TestRef,
    waitingSince?: Date,
  ): Promise<void> {
    if (buildName === null) return;
    const buildId = buildIdFor(orgId, buildName);
    let variant = ref.variant ?? defaultVariant(platform);
    await this.db.$transaction(async (tx: Tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${TEST_CASE_LOCK_TIMEOUT}'`);
      // It may be the build's first word: no session of it has started. DO NOTHING takes no lock
      // on a row that exists, so a report holding it does not hold this up.
      await tx.$executeRawUnsafe(
        `INSERT INTO "Build" (id, name, organization_id, "updatedAt") VALUES ($1, $2, $3, ${NOW})
         ON CONFLICT (id) DO NOTHING`,
        buildId,
        buildName,
        orgId,
      );
      if (ref.variant === null && variant === '') {
        // A request that named no platform: the variant the test already runs under, when it
        // has only one, rather than a '' attempt beside it that a report could not choose from.
        const known = (await this.variantsOf(tx, orgId, buildId, [ref.testCase])).get(ref.testCase);
        if (known?.length === 1) variant = known[0];
      }
      // As a link would have: a running attempt of the test on another platform is the one
      // this request belonged to (the second phone of the test), so nothing is written for it.
      variant = await this.lockVariant(tx, orgId, buildId, buildId, ref, {
        platform,
        own: variant,
      });
      const newest = await tx.testCase.findFirst({
        where: { organizationId: orgId, buildId, testId: ref.testCase, variant },
        orderBy: { attempt: 'desc' },
        select: { attempt: true, status: true, endedAt: true },
      });
      if (newest?.status === 'running') return;
      if (newest?.endedAt && waitingSince && newest.endedAt >= waitingSince) return;
      if ((await this.countOf(tx, orgId, buildId)) >= this.maxPerBuild) {
        log.warn(
          `A test of build ${buildId} was not recorded as not run: the build holds ${this.maxPerBuild} test cases`,
        );
        return;
      }
      // On the database's clock, the one `waitingSince` (the request's `queued_at`) is on, so the
      // next request's comparison with this end is one clock: a Hub whose clock trails the
      // database's would otherwise date this end before a request queued ahead of it, and that
      // request would add a second attempt. clock_timestamp(), not now(): taken after the lock.
      const [{ now }]: Array<{ now: Date }> = await tx.$queryRawUnsafe(
        `SELECT clock_timestamp() AT TIME ZONE 'utc' AS now`,
      );
      await tx.testCase.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          buildId,
          suite: ref.suite,
          testId: ref.testCase,
          variant,
          attempt: (newest?.attempt ?? 0) + 1,
          status: 'not_run',
          source: 'session',
          startedAt: now,
          endedAt: now,
        },
      });
    });
  }

  /**
   * Where a session stands for its tests: `running`, `ended`, `manual` (never a test case), or
   * null when it has no history row (still waiting for a device, or another organisation's).
   */
  async sessionState(
    orgId: string,
    sessionId: string,
  ): Promise<'running' | 'ended' | 'manual' | null> {
    const row = await this.db.session.findFirst({
      where: { id: sessionId, organizationId: orgId },
      select: { status: true, origin: true },
    });
    if (!row) return null;
    if (row.origin === 'manual') return 'manual';
    return (STATUS_BUCKETS.running as readonly string[]).includes(row.status) ? 'running' : 'ended';
  }

  /**
   * Called just before a session's end that names no verdict of its own (the quit, a lease-only
   * end with no `result`): whether a test of it failed, so the session ends failed
   * (`test_failed`). A test failed when the newest of its closed windows on this session (per
   * test id and variant) that has a verdict says `failed`: a test that failed and then passed on
   * a retry in the same session does not fail it, and a retry closed with no verdict leaves the
   * failure standing. If so, a window still open is closed `unknown` in the same transaction,
   * under the session's row lock: the failing test is another one. That close is best effort: a
   * failure it meets (a lock it waited on past `TEST_CASE_LOCK_TIMEOUT` among them) is rolled
   * back to its savepoint and the answer is still true, since the failed test is already known.
   */
  async failedForEnd(orgId: string, sessionId: string, now: Date = new Date()): Promise<boolean> {
    return this.db.$transaction(async (tx: Tx) => {
      if (!(await this.lockSession(tx, orgId, sessionId))) return false;
      const [{ failed }]: Array<{ failed: number }> = await tx.$queryRawUnsafe(
        `SELECT count(*)::int AS failed FROM (
           SELECT DISTINCT ON (tc.test_id, tc.variant) l.status
             FROM test_case_sessions l
             JOIN test_cases tc ON tc.id = l.test_case_id AND tc.organization_id = l.organization_id
            WHERE l.organization_id = $1 AND l.session_id = $2 AND l.from_at IS NOT NULL
              AND l.status IN ('passed', 'failed', 'skipped')
            ORDER BY tc.test_id, tc.variant, l.to_at DESC, l.from_at DESC, l.id DESC
         ) AS newest
          WHERE status = 'failed'`,
        orgId,
        sessionId,
      );
      if (failed === 0) return false;
      await tx.$executeRawUnsafe('SAVEPOINT close_open_test');
      try {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${TEST_CASE_LOCK_TIMEOUT}'`);
        await this.closeOpenAndSettle(tx, orgId, sessionId, now);
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT close_open_test');
      } catch (err: any) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT close_open_test');
        log.warn(
          `Session ${sessionId}: its open test was left open (${err?.meta?.code ?? err?.code ?? 'error'})`,
        );
      }
      return true;
    });
  }

  /**
   * Joins the newest attempt of the key while it is running, else starts the next one. The
   * caller holds the key's lock. With no build, only this session's own cases share the key.
   */
  private async attach(
    tx: Tx,
    a: {
      orgId: string;
      sessionId: string;
      buildId: string | null;
      ref: TestRef;
      variant: string;
      fromAt: Date | null;
      startedAt: Date;
    },
  ): Promise<{ testCaseId: string }> {
    const newest = await tx.testCase.findFirst({
      where: {
        organizationId: a.orgId,
        testId: a.ref.testCase,
        variant: a.variant,
        buildId: a.buildId,
        ...(a.buildId === null && { sessions: { some: { sessionId: a.sessionId } } }),
      },
      orderBy: { attempt: 'desc' },
      select: { id: true, attempt: true, status: true },
    });
    let testCaseId: string;
    if (newest?.status === 'running') {
      testCaseId = newest.id;
    } else {
      // Before anything is written: the caller decides what a full build means for it.
      if (a.buildId !== null && (await this.countOf(tx, a.orgId, a.buildId)) >= this.maxPerBuild)
        throw new BuildFull();
      testCaseId = randomUUID();
      await tx.testCase.create({
        data: {
          id: testCaseId,
          organizationId: a.orgId,
          buildId: a.buildId,
          suite: a.ref.suite,
          testId: a.ref.testCase,
          variant: a.variant,
          attempt: (newest?.attempt ?? 0) + 1,
          status: 'running',
          source: 'session',
          startedAt: a.startedAt,
        },
      });
    }
    await tx.testCaseSession.create({
      data: {
        id: randomUUID(),
        organizationId: a.orgId,
        testCaseId,
        sessionId: a.sessionId,
        role: a.ref.role,
        fromAt: a.fromAt,
      },
    });
    return { testCaseId };
  }

  /**
   * Works out each test case's verdict from its links: one statement, the only place a
   * session-made verdict is written. A window gives its own status (running while open); a
   * whole-session link its session's result. Then failed, running, all skipped, all passed, or
   * no verdict. A verdict a report set is never changed here.
   */
  private async settle(tx: Tx, orgId: string, testCaseIds: string[], now: Date): Promise<void> {
    await tx.$executeRawUnsafe(
      `WITH verdicts AS (
         SELECT l.test_case_id,
                CASE
                  WHEN l.from_at IS NOT NULL THEN COALESCE(l.status, 'running')
                  WHEN s.status IN (${statusList('running')}) THEN 'running'
                  WHEN s.status IN (${statusList('failed')}) THEN 'failed'
                  WHEN s.status IN (${statusList('passed')}) THEN 'passed'
                  ELSE 'unknown'
                END AS verdict,
                CASE WHEN l.from_at IS NOT NULL THEN l.to_at ELSE s."endTime" END AS ended_at
           FROM test_case_sessions l
           LEFT JOIN "Session" s ON s.id = l.session_id AND s.organization_id = l.organization_id
          WHERE l.organization_id = $1 AND l.test_case_id = ANY($2::text[])
       ), settled AS (
         SELECT test_case_id,
                CASE
                  WHEN bool_or(verdict = 'failed') THEN 'failed'
                  WHEN bool_or(verdict = 'running') THEN 'running'
                  WHEN bool_and(verdict = 'skipped') THEN 'skipped'
                  WHEN bool_and(verdict = 'passed') THEN 'passed'
                  ELSE 'unknown'
                END AS status,
                COALESCE(max(ended_at), ${AT(3)}) AS ended_at
           FROM verdicts
          GROUP BY test_case_id
       )
       UPDATE test_cases tc
          SET status = v.status,
              ended_at = CASE WHEN v.status = 'running' THEN NULL ELSE v.ended_at END,
              duration_ms = CASE WHEN v.status = 'running' THEN NULL
                ELSE GREATEST(0, round(extract(epoch FROM v.ended_at - tc.started_at) * 1000))::int
              END
         FROM settled v
        WHERE tc.id = v.test_case_id AND tc.organization_id = $1 AND tc.source <> 'report'`,
      orgId,
      testCaseIds,
      now.toISOString(),
    );
  }

  /** Takes the keys' locks in one statement, in a fixed order, so no two callers deadlock. */
  private async lock(tx: Tx, keys: string[]): Promise<void> {
    await tx.$queryRawUnsafe(
      `SELECT count(*)::int AS locked FROM (
         SELECT pg_advisory_xact_lock(hashtext('xenon.test-case'), k)::text
           FROM (SELECT DISTINCT hashtext(key) AS k FROM unnest($1::text[]) AS key ORDER BY 1) AS sorted
       ) AS held`,
      keys,
    );
  }

  /**
   * The session row, locked so its windows and links cannot change while the caller reads them.
   */
  private async lockSession(tx: Tx, orgId: string, sessionId: string): Promise<SessionRow | null> {
    const rows: SessionRow[] = await tx.$queryRawUnsafe(
      `SELECT status, origin, build_id AS "buildId", device_platform AS platform
           FROM "Session" WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      sessionId,
      orgId,
    );
    return rows[0] ?? null;
  }

  /** Closes the session's open window with no verdict and settles its test case. */
  private async closeOpenAndSettle(
    tx: Tx,
    orgId: string,
    sessionId: string,
    now: Date,
  ): Promise<void> {
    const testCaseId = await this.closeOpenWindow(tx, orgId, sessionId, 'unknown', now);
    if (!testCaseId) return;
    await this.lock(
      tx,
      this.keysOf(orgId, sessionId, await this.casesOf(tx, orgId, sessionId, testCaseId)),
    );
    await this.settle(tx, orgId, [testCaseId], now);
  }

  /** Closes the session's open window with `status`; the test case it belonged to, if any. */
  private async closeOpenWindow(
    tx: Tx,
    orgId: string,
    sessionId: string,
    status: string,
    now: Date,
  ): Promise<string | null> {
    const rows: Array<{ testCaseId: string }> = await tx.$queryRawUnsafe(
      `UPDATE test_case_sessions SET to_at = ${AT(4)}, status = $3
        WHERE organization_id = $1 AND session_id = $2 AND from_at IS NOT NULL AND status IS NULL
        RETURNING test_case_id AS "testCaseId"`,
      orgId,
      sessionId,
      status,
      now.toISOString(),
    );
    return rows[0]?.testCaseId ?? null;
  }

  /** The test cases the session is linked to (or the one named), with what makes their keys. */
  private casesOf(
    tx: Tx,
    orgId: string,
    sessionId: string,
    testCaseId?: string,
  ): Promise<Array<{ id: string; buildId: string | null; testId: string; variant: string }>> {
    return tx.testCase.findMany({
      where: {
        organizationId: orgId,
        sessions: { some: { sessionId } },
        ...(testCaseId && { id: testCaseId }),
      },
      select: { id: true, buildId: true, testId: true, variant: true },
    });
  }

  private keysOf(
    orgId: string,
    sessionId: string,
    rows: Array<{ buildId: string | null; testId: string; variant: string }>,
  ): string[] {
    return rows.map((r) => keyOf(orgId, r.buildId ?? sessionId, r.testId, r.variant));
  }
}

/** A reported test whose text Postgres can store. */
function storable(t: ReportInput['tests'][number]): ReportInput['tests'][number] {
  return {
    ...t,
    testCase: wellFormed(t.testCase),
    suite: wellFormed(t.suite),
    message: wellFormed(t.message),
    variant: wellFormed(t.variant),
  };
}

/**
 * Each reported test's variant: its own, else the upload's, else the only one its test id has in
 * the build, else '' when it has none; null (ambiguous, left out) for several and none named.
 */
function resolveVariants(input: ReportInput, inBuild: Map<string, string[]>): Array<string | null> {
  return input.tests.map((t) => {
    const named = t.variant || input.variant;
    if (named) return named;
    const known = inBuild.get(t.testCase) ?? [];
    if (known.length > 1) return null;
    return known[0] ?? '';
  });
}

/**
 * Which attempt each reported test sets, or that it is a new one. Per test key, among attempts no
 * report has named: a test with a start first takes the attempt that started nearest, within its
 * duration or a minute. Every test still without one (no start, or none inside its window: report
 * times are the framework's clock; a suite's timestamp is never a test's start) then goes from
 * the newest attempt backwards, last entry first, since a report lists a rerun's earlier tries
 * before its final one. Only what is left is a new attempt, numbered in report order; so when a
 * report lists a test more often than it has free attempts, numbering can run against time.
 */
function planReport(
  tests: ReportInput['tests'],
  variants: string[],
  rows: Attempt[],
): { updates: Assignment[]; creates: Assignment[] } {
  type Group = { free: Attempt[]; max: number };
  const groups = new Map<string, Group>();
  const keyFor = (testId: string, variant: string) => `${testId}\u001f${variant}`;
  for (const row of rows) {
    const key = keyFor(row.testId, row.variant);
    const g = groups.get(key) ?? { free: [], max: 0 };
    if (row.reportId === null) g.free.push(row);
    g.max = Math.max(g.max, row.attempt);
    groups.set(key, g);
  }
  const groupOf = (a: Assignment): Group => {
    const key = keyFor(a.test.testCase, a.variant);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { free: [], max: 0 }));
    return g;
  };
  const take = (g: Group, a: Assignment, row: Attempt) => {
    a.row = row;
    g.free = g.free.filter((r) => r !== row);
  };

  const plan: Assignment[] = tests.map((test, i) => ({ test, variant: variants[i], row: null }));
  for (const a of plan) {
    if (!a.test.startedAt) continue;
    const g = groupOf(a);
    const at = a.test.startedAt.getTime();
    const window = Math.max(a.test.durationMs ?? 0, MATCH_WINDOW_MS);
    let best: Attempt | null = null;
    let bestDistance = Infinity;
    // `free` is in attempt order, so a tie goes to the earlier attempt.
    for (const row of g.free) {
      const distance = Math.abs(row.startedAt.getTime() - at);
      if (distance <= window && distance < bestDistance) {
        best = row;
        bestDistance = distance;
      }
    }
    if (best) take(g, a, best);
  }
  for (let i = plan.length - 1; i >= 0; i--) {
    const a = plan[i];
    if (a.row) continue;
    const g = groupOf(a);
    const newest = g.free[g.free.length - 1];
    if (newest) take(g, a, newest);
  }
  for (const a of plan) {
    if (!a.row) a.attempt = ++groupOf(a).max;
  }
  return { updates: plan.filter((a) => a.row), creates: plan.filter((a) => !a.row) };
}
