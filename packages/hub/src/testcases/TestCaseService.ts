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
import { createLogger } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { STATUS_BUCKETS } from '../session/RunHistory';
import { defaultVariant, type TestRef } from './identity';

const log = createLogger('TestCaseService');

/** Windows one session may open; a suite looping on `startTest` stops here. */
export const MAX_WINDOWS_PER_SESSION = 200;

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

/** The test case key; with no build, the session stands in for it so the case stands alone. */
function keyOf(orgId: string, scope: string, testId: string, variant: string): string {
  return [orgId, scope, testId, variant].join('\u001f');
}

/** A timestamp parameter for the `TIMESTAMP(3)` columns, which hold UTC. */
const AT = (n: number) => `($${n}::timestamptz AT TIME ZONE 'utc')`;

const statusList = (bucket: keyof typeof STATUS_BUCKETS) =>
  STATUS_BUCKETS[bucket].map((s) => `'${s}'`).join(', ');

export class TestCaseService {
  private readonly db: any;

  constructor(deps: { db: any }) {
    this.db = deps.db;
  }

  /** Links a whole session to its test case, inside the transaction that writes the session. */
  async linkSession(
    tx: Tx,
    at: { orgId: string; sessionId: string; buildId: string | null; platform: string | null },
    ref: TestRef,
  ): Promise<{ testCaseId: string }> {
    const variant = ref.variant ?? defaultVariant(at.platform);
    await this.lock(tx, [keyOf(at.orgId, at.buildId ?? at.sessionId, ref.testCase, variant)]);
    return this.attach(tx, { ...at, ref, variant, fromAt: null, startedAt: new Date() });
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
      const variant = ref.variant ?? defaultVariant(session.platform);
      const scope = session.buildId ?? sessionId;
      await this.lock(tx, [
        ...this.keysOf(orgId, sessionId, previous),
        keyOf(orgId, scope, ref.testCase, variant),
      ]);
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
   * another.
   */
  async notRun(
    orgId: string,
    buildName: string | null,
    platform: string | null,
    ref: TestRef,
    waitingSince?: Date,
  ): Promise<void> {
    const variant = ref.variant ?? defaultVariant(platform);
    const now = new Date();
    await this.db.$transaction(async (tx: Tx) => {
      let buildId: string | null = null;
      let attempt = 1;
      if (buildName !== null) {
        buildId = buildIdFor(orgId, buildName);
        // It may be the build's first word: no session of it has started.
        await tx.build.upsert({
          where: { id: buildId },
          create: { id: buildId, name: buildName, organizationId: orgId },
          update: {},
        });
        await this.lock(tx, [keyOf(orgId, buildId, ref.testCase, variant)]);
        const newest = await tx.testCase.findFirst({
          where: { organizationId: orgId, buildId, testId: ref.testCase, variant },
          orderBy: { attempt: 'desc' },
          select: { attempt: true, status: true, endedAt: true },
        });
        if (newest?.status === 'running') return;
        if (newest?.endedAt && waitingSince && newest.endedAt >= waitingSince) return;
        attempt = (newest?.attempt ?? 0) + 1;
      }
      await tx.testCase.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          buildId,
          suite: ref.suite,
          testId: ref.testCase,
          variant,
          attempt,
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
   * end with no `result`): whether a window of it closed `failed`, so the session ends failed
   * (`test_failed`). If so, a window still open is closed `unknown` in the same transaction,
   * under the session's row lock: the failing test is another one. That close is best effort: a
   * failure it meets is rolled back to its savepoint and the answer is still true, since the
   * failed test is already known.
   */
  async failedForEnd(orgId: string, sessionId: string, now: Date = new Date()): Promise<boolean> {
    return this.db.$transaction(async (tx: Tx) => {
      if (!(await this.lockSession(tx, orgId, sessionId))) return false;
      const failed = await tx.testCaseSession.count({
        where: { organizationId: orgId, sessionId, fromAt: { not: null }, status: 'failed' },
      });
      if (failed === 0) return false;
      await tx.$executeRawUnsafe('SAVEPOINT close_open_test');
      try {
        await this.closeOpenAndSettle(tx, orgId, sessionId, now);
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT close_open_test');
      } catch (err: any) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT close_open_test');
        log.warn(`Session ${sessionId}: its open test was left open (${err?.code ?? 'error'})`);
      }
      return true;
    });
  }

  /** Whether a window of this session closed `failed`: such a test fails its session. */
  async hasFailedTest(orgId: string, sessionId: string): Promise<boolean> {
    const failed = await this.db.testCaseSession.count({
      where: { organizationId: orgId, sessionId, fromAt: { not: null }, status: 'failed' },
    });
    return failed > 0;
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
