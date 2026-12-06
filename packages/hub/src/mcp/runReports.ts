/**
 * The two reports an agent reads after it ran a suite on its own machine: one build, one session.
 * Pure over the readers the Hub already has; every list is bounded and every free-text field is
 * cut, so a report is always small enough to put in a model's context.
 */
import type { Principal } from '../auth/principal';
import {
  bucketOf,
  type BuildSummary,
  type RunHistory,
  type TestCounts,
} from '../session/RunHistory';
import type { CommandTimeline } from '../automation/CommandTimeline';
import type { SessionCrashService } from '../session/SessionCrashService';
import { hiddenKindsFor, type ArtifactService } from '../artifacts/ArtifactService';
import type { TeamVisibility } from '../teams/TeamVisibility';
import type { TestCaseReads } from '../testcases/TestCaseReads';
import { ToolRefusal } from './refusal';

export const TEXT_MAX = 1_000;
export const SESSIONS_MAX = 200;
export const FAILURE_DETAIL_MAX = 20;
export const RECENT_COMMANDS = 30;
export const ARTIFACTS_MAX = 50;
// SelectorHealthService.events answers 200 at most, so one more than this can be asked for.
export const HEALS_MAX = 100;
export const FAILED_TESTS_MAX = 50;

export interface ReportReaders {
  runs: Pick<RunHistory, 'build' | 'list'>;
  visibility: Pick<TeamVisibility, 'runScope' | 'sessionHidden'>;
  sessions: {
    find(
      orgId: string,
      id: string,
    ): Promise<{
      status: string;
      failureReason: string | null;
      failureCategory: string | null;
      aiAnalysis: string | null;
      startTime: Date;
      endTime: Date | null;
      build: string | null;
      /** `manual` for a kept or unkept take-control session (ADR-0059); absent is a test. */
      origin?: string | null;
    } | null>;
  };
  timeline: Pick<CommandTimeline, 'outline'>;
  crashes: Pick<SessionCrashService, 'list' | 'countByKind'>;
  artifacts: Pick<ArtifactService, 'list'>;
  /** Absent where self-healing is not wired: a report then lists no heals. */
  healing?: {
    events(orgId: string, o: { sessionId: string; limit: number }): Promise<{ events: any[] }>;
  } | null;
  /** The build's failed test ids; absent, a report gives the counts and no ids. */
  testCases?: Pick<TestCaseReads, 'failedTestIds'> | null;
}

export interface Failure {
  reason: string | null;
  category: string | null;
  likelyCause: string | null;
  crashes: { crash: number; anr: number };
}

export interface BuildReport {
  build: string;
  totals: {
    total: number;
    passed: number;
    failed: number;
    running: number;
    other: number;
    overLimit: number;
    started: string;
    lastActivity: string;
  };
  running: number;
  complete: boolean;
  devices: { name: string; platform: string; total: number; passed: number; failed: number }[];
  sessions: {
    id: string;
    name: string | null;
    device: { name: string | null; platform: string };
    /** The bucket: `passed`, `failed`, `running` or `other`. */
    status: string;
    startedAt: string;
    durationMs: number | null;
    failure?: Failure;
  }[];
  truncated: boolean;
  failuresTruncated: boolean;
  /**
   * The build's tests, one per test id and variant by its newest attempt; null when it has none.
   * `failedIds`: test ids only (never their failure text), at most `FAILED_TESTS_MAX`.
   */
  tests:
    | (TestCounts & {
        failedIds: string[];
        failedIdsTruncated: boolean;
      })
    | null;
}

export interface Command {
  seq: number;
  /** `command`, `step`, `note`, `heal` or `status` (a verdict, or why the session ended). */
  kind: string;
  at: string;
  name: string;
  detail: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  durationMs: number;
  error: string | null;
  message: string | null;
  screenshotArtifactId: string | null;
}

export interface SessionReport {
  id: string;
  build: string | null;
  /**
   * The bucket, as the build report gives it. A manual session (the dashboard's take control,
   * ADR-0059) is not a test run: `running`, else `ended`, never passed or failed.
   */
  status: string;
  /** `test`, or `manual` for a take-control session. */
  origin: 'test' | 'manual';
  startedAt: string;
  endedAt: string | null;
  failure: { reason: string | null; category: string | null; likelyCause: string | null };
  firstFailure: Command | null;
  recent: Command[];
  /** The timeline is full: what the session did after it is not there. */
  timelineTruncated: boolean;
  crashes: { kind: string; process: string; app: boolean | null; at: string; summary: string }[];
  heals: {
    selector: string;
    strategy: string;
    tier: number | string;
    healedSelector: string;
    healedStrategy: string;
  }[];
  healsTruncated: boolean;
  artifacts: {
    id: string;
    kind: string;
    name: string | null;
    sizeBytes: number;
    createdAt: string;
  }[];
  artifactsTruncated: boolean;
}

/** The session row a report starts from, read within the caller's organisation only. */
export function sessionFinder(db: any): ReportReaders['sessions'] {
  return {
    async find(orgId, id) {
      const row = await db.session.findFirst({
        where: { id, organizationId: orgId },
        select: {
          status: true,
          failureReason: true,
          failureCategory: true,
          aiAnalysis: true,
          startTime: true,
          endTime: true,
          build: { select: { name: true } },
          origin: true,
        },
      });
      return row ? { ...row, build: row.build?.name ?? null } : null;
    },
  };
}

/** The one place text is cut: reasons and summaries come from tests and the device. */
const cut = (s: string | null | undefined): string | null =>
  s == null ? null : s.length > TEXT_MAX ? s.slice(0, TEXT_MAX) : s;

const notFound = (what: string, id: string) =>
  new ToolRefusal('not_found', `${what} with id ${id} not found`);

export async function buildReport(
  r: ReportReaders,
  p: Principal,
  build: string,
): Promise<BuildReport> {
  const scope = await r.visibility.runScope(p);
  const summary: BuildSummary | null = await r.runs.build(p.orgId, build, scope);
  // A build hidden by team pools has no visible session, so it reads as missing too.
  if (!summary) throw new ToolRefusal('not_found', `Build ${build} not found`);
  const { sessions, nextBefore } = await r.runs.list(p.orgId, {
    build,
    scope,
    limit: SESSIONS_MAX,
  });
  const failedIds = sessions.filter((s) => bucketOf(s.status) === 'failed').map((s) => s.id);
  const detailed = new Set(failedIds.slice(0, FAILURE_DETAIL_MAX));

  const out: BuildReport['sessions'] = [];
  for (const s of sessions) {
    const endedMs = s.endedAt ? Date.parse(s.endedAt) : null;
    const entry: BuildReport['sessions'][number] = {
      id: s.id,
      name: cut(s.name),
      device: { name: cut(s.device.name), platform: s.device.platform },
      status: bucketOf(s.status),
      startedAt: s.startedAt,
      durationMs: endedMs === null ? null : Math.max(0, endedMs - Date.parse(s.startedAt)),
    };
    if (detailed.has(s.id)) {
      const row = await r.sessions.find(p.orgId, s.id);
      entry.failure = {
        reason: cut(row?.failureReason ?? s.failureReason),
        category: row?.failureCategory ?? s.failureCategory ?? null,
        likelyCause: cut(row?.aiAnalysis),
        crashes: await r.crashes.countByKind(p.orgId, s.id),
      };
    }
    out.push(entry);
  }

  // Never the build's information: its run URL would be a URL in the report.
  const counts = summary.tests ?? null;
  let tests: BuildReport['tests'] = null;
  if (counts) {
    const failed =
      counts.failed > 0 && r.testCases
        ? await r.testCases.failedTestIds(p.orgId, build, scope, FAILED_TESTS_MAX)
        : { ids: [], truncated: counts.failed > 0 };
    tests = {
      ...counts,
      failedIds: failed.ids.map((id) => cut(id) as string),
      failedIdsTruncated: failed.truncated,
    };
  }

  return {
    build: cut(summary.name) as string,
    totals: {
      total: summary.total,
      passed: summary.passed,
      failed: summary.failed,
      running: summary.running,
      other: summary.other,
      overLimit: summary.overLimit,
      started: summary.startedAt,
      lastActivity: summary.lastActivityAt,
    },
    running: summary.running,
    complete: summary.running === 0,
    devices: (summary.devices ?? []).map((d) => ({
      name: cut(d.name) as string,
      platform: d.platform,
      total: d.total,
      passed: d.passed,
      failed: d.failed,
    })),
    sessions: out,
    truncated: nextBefore !== null,
    // Also true when failed sessions lie beyond the listed ones.
    failuresTruncated: summary.failed > detailed.size,
    tests,
  };
}

const commandOf = (e: any): Command => ({
  seq: e.seq,
  kind: e.kind,
  at: e.at,
  name: cut(e.name) ?? '',
  detail: cut(e.detail),
  method: e.method,
  path: cut(e.path),
  status: e.status,
  durationMs: e.durationMs,
  error: cut(e.error),
  message: cut(e.message),
  screenshotArtifactId: e.screenshotArtifactId,
});

export async function sessionReport(
  r: ReportReaders,
  p: Principal,
  sessionId: string,
): Promise<SessionReport> {
  const row = await r.sessions.find(p.orgId, sessionId);
  if (!row || (await r.visibility.sessionHidden(p, sessionId))) {
    throw notFound('Session', sessionId);
  }

  const outline = await r.timeline.outline(p.orgId, sessionId, RECENT_COMMANDS);

  const crashRows = await r.crashes.list(p.orgId, sessionId);
  const events = r.healing
    ? (await r.healing.events(p.orgId, { sessionId, limit: HEALS_MAX + 1 })).events
    : [];
  const artifacts = await r.artifacts.list(p.orgId, {
    sessionId,
    hidden: hiddenKindsFor(p),
    limit: ARTIFACTS_MAX + 1,
  });

  const manual = row.origin === 'manual';
  return {
    id: sessionId,
    build: cut(row.build),
    // A lapsed lease stores `failed` on a manual session; the dashboard says "Running" while it
    // runs and "Ended" after, whatever it stored. Its reason stays under `failure`.
    status: manual ? (row.status === 'running' ? 'running' : 'ended') : bucketOf(row.status),
    origin: manual ? 'manual' : 'test',
    startedAt: row.startTime.toISOString(),
    endedAt: row.endTime ? row.endTime.toISOString() : null,
    failure: {
      reason: cut(row.failureReason),
      category: row.failureCategory,
      likelyCause: cut(row.aiAnalysis),
    },
    firstFailure: outline?.firstFailure ? commandOf(outline.firstFailure) : null,
    recent: outline?.recent.map(commandOf) ?? [],
    timelineTruncated: outline?.full ?? false,
    crashes: crashRows.map((c) => ({
      kind: c.kind,
      process: cut(c.process) ?? '',
      app: c.app,
      at: new Date(c.at).toISOString(),
      summary: cut(c.summary) ?? '',
    })),
    heals: events.slice(0, HEALS_MAX).map((e: any) => ({
      selector: cut(e.originalSelector) ?? '',
      strategy: e.originalStrategy,
      tier: e.tier,
      healedSelector: cut(e.healedSelector) ?? '',
      healedStrategy: e.healedStrategy,
    })),
    healsTruncated: events.length > HEALS_MAX,
    artifacts: artifacts.slice(0, ARTIFACTS_MAX).map((a) => ({
      id: a.id,
      kind: a.kind,
      name: a.name,
      sizeBytes: a.sizeBytes,
      createdAt: a.createdAt,
    })),
    artifactsTruncated: artifacts.length > ARTIFACTS_MAX,
  };
}
