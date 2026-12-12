import { Router } from 'express';
import type { Request, Response } from 'express';
import { requirePermission } from '../auth/middleware';
import { SESSION_OWNED_BY_ANOTHER, mayActOnSession } from '../auth/sessionOwnership';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { PoolAccessError, SelectorError, TeamRequiredError } from '../device/selection';
import { SdkLeaseError } from '../lease/SdkLeaseService';
import {
  ManualNotAllowedError,
  type LeasedSessionService,
  type SessionOutcome,
} from '../session/LeasedSessionService';
import { ScreenshotError, type ScreenshotService } from '../session/ScreenshotService';
import { NotSessionCreatorError, type ManualSessions } from '../session/manualSessions';
import { DeviceConfigError, type DeviceConfigService } from '../session/DeviceConfigService';
import { NetworkControlError, type NetworkControlService } from '../session/NetworkControlService';
import type { CommandTimeline } from '../automation/CommandTimeline';
import { extractCredential } from '../auth/credentials';
import {
  DeviceLogError,
  filterFromQuery,
  type DeviceLogService,
  type LiveLogEvent,
} from '../session/DeviceLogService';
import { ClipboardError, type ClipboardService } from '../session/ClipboardService';
import { InspectError, type SessionInspector } from '../automation/SessionInspector';
import {
  MAX_LIVE_LIMIT,
  NetworkLiveError,
  type NetworkLiveService,
} from '../session/NetworkLiveService';
import type { SessionMetricsService } from '../session/SessionMetricsService';
import type { SessionCrashService } from '../session/SessionCrashService';
import { MAX_TREND_DAYS, type SessionPerformance } from '../session/SessionPerformance';
import type { FailureAnalysis } from '../failures/FailureAnalysis';
import {
  BugReportError,
  parseBugReportQuery,
  type BugReportService,
} from '../failures/BugReportService';
import { hiddenKindsFor } from '../artifacts/ArtifactService';
import { zipHeaders } from '../artifacts/zipStream';
import { MarkError, type RecordingMarks } from '../recordings/RecordingMarks';
import type { ProofBundleService } from '../recordings/ProofBundleService';
import { RecordingControlError, type RecordingControl } from '../recordings/RecordingControl';
import type { BurnInService } from '../recordings/BurnIn';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { actsOnOthersSessions } from '../auth/sessionOwnership';
import {
  RunFilterError,
  exportFileName,
  runFilterFromQuery,
  sessionsCsv,
  type RunHistory,
} from '../session/RunHistory';
import type { TestCaseReads } from '../testcases/TestCaseReads';
import type { TestCaseService } from '../testcases/TestCaseService';
import { endVerdictFromArgs, testRefFromArgs } from '../testcases/identity';
import { createLogger } from '@xenon-device-management/core';

const log = createLogger('V1SessionRouter');

const MAX_WAIT_MS = 120_000;
/** A live-log viewer this far behind is ended rather than buffered without bound. */
const MAX_VIEWER_BUFFER_BYTES = 4 * 1024 * 1024;

const HTTP_STATUS: Record<SessionOutcome['status'], number> = {
  ALLOCATED: 201,
  QUEUED: 202,
  FAILED: 503,
  TIMED_OUT: 408,
  CANCELLED: 200,
  ENDED: 200,
  EXPIRED: 200,
};

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * Lease-backed sessions on the Node protocol v1 path. Mounted at /xenon/api/v1/sessions.
 *
 *   GET    /                 the organisation's sessions, newest first (?limit=&before=&beforeId=
 *                            and the filters below)
 *   GET    /summary          totals for the filters: pass rate, failed, running now, median length
 *   GET    /export           the filtered sessions as CSV or JSON (?format=csv|json), at most 5000
 *                            Filters: ?status=passed|failed|running|other&build=&tag=&q=&since=&until=
 *                            &origin=test|manual|all (default test; unkept manual sessions never)
 *   GET    /recent-manual    the caller's own unkept manual sessions, each with when it is purged,
 *                            and the grace period in hours (`graceHours`)
 *   POST   /                 { capabilities, ttlMs?, queueTimeoutMs?, priority?, waitMs? }; a W3C
 *                            `traceparent` header puts its spans in the caller's trace (ADR-0040)
 *   GET    /:sessionId       poll a queued request, or read an allocated one
 *   POST   /:sessionId/renew { ttlMs? }
 *   POST   /:sessionId/keep  keep a manual session (take control) as history: its creator only
 *   POST   /:sessionId/screenshots  capture the session's device; a screenshot artifact
 *   POST   /:sessionId/network { profile, packetLoss? } | { airplane }: a held device's network
 *                            (devices:control; not an Appium session's, docs/adr/0032)
 *   POST   /:sessionId/device-config { locale?, timeZone?, appearance?, fontScale?,
 *                            displayDensity?, time?, location?, screenLock?, orientation? }: set them on the session's
 *                            device until the lease ends (ADR-0024)
 *   GET    /:sessionId/commands     the timeline of an Appium session (?after=<seq>&limit=)
 *   GET    /:sessionId/crashes      its app crashes and ANRs, oldest first (artifacts:read;
 *                            ADR-0058)
 *   GET    /:sessionId/clipboard    the device's clipboard as text (ADR-0029)
 *   GET    /:sessionId/network/requests  the capture's exchanges changed after a cursor, as HAR
 *                            entries without bodies (?since=&limit=), while the lease is held
 *   GET    /:sessionId/network/requests/:requestId  one exchange with its bodies (ADR-0034)
 *   GET    /:sessionId/device-log/live  the device's log as it is written, one JSON event a
 *                            line (?level=&process=&contains=), until the lease ends (ADR-0029)
 *   GET    /:sessionId/inspect/source   the running test's page source, read only (ADR-0042)
 *   GET    /:sessionId/inspect/window   its window in the driver's units
 *   POST   /:sessionId/inspect/find     { strategy, selector }: matches and the one rect, never
 *                            an action
 *   POST   /:sessionId/recording/start|stop  record the session's device from now, or stop
 *                            (devices:control, the session's creator, lease held; ADR-0048)
 *   GET    /:sessionId/recording/burned?part=N  that part as MP4 with its marks burned in
 *                            (artifacts:read; 501 without ffmpeg; ADR-0048)
 *   GET    /:sessionId/test-cases  the tests it served, in the order they began on it
 *   POST   /:sessionId/test-cases/start { testCase, suite?, role?, variant? }: a test starts
 *                            inside the running session (as `xenon: startTest`); { testCaseId }
 *   POST   /:sessionId/test-cases/end { status: passed|failed|skipped, message? }: it ends
 *   DELETE /:sessionId       cancel a queued request or end an allocated session
 *                            (?result=failed&reason=... records a failed run; with no result, a
 *                            test that ended failed fails it, reason test_failed)
 *
 * Creating, renewing and ending need `sessions:create`; reading needs only membership of the
 * session's organisation, so a viewer can follow a run. Renewing and ending are bound to the
 * session's creator: someone else's session of the organisation answers 403 unless the caller's
 * role may act on others' sessions (`auth/sessionOwnership.ts`); another organisation's 404.
 */
export function makeV1SessionRouter(
  sessions: LeasedSessionService,
  screenshots?: ScreenshotService,
  deviceConfig?: DeviceConfigService,
  timeline?: CommandTimeline,
  live?: {
    deviceLogs?: DeviceLogService;
    clipboard?: ClipboardService;
    /** The live network view (DBG-009, ADR-0034). */
    network?: NetworkLiveService;
    /** A held device's network profile or airplane mode (docs/adr/0032). */
    networkControl?: NetworkControlService;
    runs?: RunHistory;
    metrics?: SessionMetricsService;
    /** App crashes and ANRs the Node saw (docs/adr/0058). */
    crashes?: Pick<SessionCrashService, 'list'>;
    /** Thresholds and trends (docs/adr/0035). */
    performance?: Pick<SessionPerformance, 'verdictOf' | 'trends'>;
    failures?: FailureAnalysis;
    bugReports?: BugReportService;
    marks?: RecordingMarks;
    proofBundles?: ProofBundleService;
    /** Start and stop recording mid-session (docs/adr/0048). */
    recordingControl?: RecordingControl;
    /** A part with its marks burned in (docs/adr/0048). */
    burnIn?: BurnInService;
    /** Team pools (ADR-0038): sessions on devices hidden from the caller, unless theirs, are 404. */
    visibility?: TeamVisibility;
    /** The live inspector attached to a running test, read only (ADR-0042). */
    inspector?: SessionInspector;
    /** Manual sessions (take control) become history only when their tester keeps them. */
    manual?: Pick<ManualSessions, 'keep' | 'keptOf' | 'purgeAt' | 'graceMs'>;
    /** Tests started and ended inside a session, and a failed one failing its end. */
    testCases?: Pick<
      TestCaseService,
      'openWindow' | 'closeWindow' | 'failedForEnd' | 'sessionState'
    >;
    /** The tests a session served, for the session page. */
    testCaseReads?: Pick<TestCaseReads, 'forSession'>;
  },
): Router {
  const router = Router();
  const visibility = live?.visibility;

  // Every `/:sessionId` route: a session hidden from the caller is unknown, as another
  // organisation's is. One check here rather than in each service.
  router.param('sessionId', async (req, res, next, sessionId: string) => {
    try {
      if (visibility && (await visibility.sessionHidden(req.principal!, sessionId))) {
        res.status(404).json({ error: 'unknown session' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  });
  const scopeOf = async (req: Request) => (await visibility?.runScope(req.principal!)) ?? null;
  const canCreate = requirePermission('sessions:create');
  const canControl = requirePermission('devices:control');

  /**
   * Whether a test of the session said it failed (`TestCaseService.failedForEnd`, which also
   * closes a test still open with no verdict). A read that fails ends the session as today.
   */
  async function failedByTest(orgId: string, sessionId: string): Promise<boolean> {
    const testCases = live?.testCases;
    if (!testCases) return false;
    try {
      return await testCases.failedForEnd(orgId, sessionId);
    } catch (err: any) {
      log.warn(`Session ${sessionId}: its tests' verdicts were not read (${err?.code ?? 'error'})`);
      return false;
    }
  }

  /** Answers 404 or 403 and returns false unless the caller may act on this session. */
  async function mayAct(req: Request, res: Response): Promise<boolean> {
    const p = req.principal!;
    const creator = await sessions.creatorOf(req.params.sessionId, p.orgId);
    if (!creator) {
      res.status(404).json({ error: 'unknown session' });
      return false;
    }
    if (!mayActOnSession(p, creator)) {
      res.status(403).json({ error: SESSION_OWNED_BY_ANOTHER });
      return false;
    }
    return true;
  }

  // Any member may list: the listing shows what `GET /:sessionId` already shows them.
  router.get('/', async (req, res) => {
    try {
      const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return res.status(400).json({ error: 'limit must be a positive whole number' });
      }
      let before: Date | undefined;
      if (typeof req.query.before === 'string') {
        before = new Date(req.query.before);
        if (Number.isNaN(before.getTime())) {
          return res.status(400).json({ error: 'before must be a timestamp' });
        }
      }
      const runs = live?.runs;
      if (!runs) {
        // No run history: the plain list, without sessions on devices hidden from the caller.
        const hidden = (await visibility?.hiddenUdids(req.principal!)) ?? new Set<string>();
        const page = await sessions.list(req.principal!.orgId, { limit, before });
        return res.json(
          hidden.size
            ? { ...page, sessions: page.sessions.filter((s) => !hidden.has(s.device.udid)) }
            : page,
        );
      }
      const beforeId = typeof req.query.beforeId === 'string' ? req.query.beforeId : undefined;
      const filter = runFilterFromQuery(req.query as Record<string, unknown>);
      const page = await runs.list(req.principal!.orgId, {
        ...filter,
        limit,
        before,
        beforeId,
        scope: await scopeOf(req),
      });
      // `mine`: the caller started it, so the dashboard may offer the read-only inspector on it.
      const mine = await runs.createdBy(
        req.principal!.orgId,
        page.sessions.map((s) => s.id),
        req.principal!.actor,
      );
      res.json({ ...page, sessions: page.sessions.map((s) => ({ ...s, mine: mine.has(s.id) })) });
    } catch (err: any) {
      if (err instanceof RunFilterError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Counted over everything the filters match, not over a page.
  router.get('/summary', async (req, res) => {
    const runs = live?.runs;
    if (!runs) return res.status(503).json({ error: 'not configured' });
    try {
      const filter = runFilterFromQuery(req.query as Record<string, unknown>);
      res.json(await runs.summary(req.principal!.orgId, { ...filter, scope: await scopeOf(req) }));
    } catch (err: any) {
      if (err instanceof RunFilterError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: 'internal error' });
    }
  });

  // CPU and memory across sessions, per day or per build (PERF-012, docs/adr/0035): the same
  // filters as a listing, plus one app and platform, over the rolled-up sessions only.
  router.get('/performance-trends', async (req, res) => {
    const runs = live?.runs;
    const performance = live?.performance;
    if (!runs || !performance) return res.status(503).json({ error: 'not configured' });
    const one = (name: string): string | undefined | null => {
      const v = req.query[name];
      if (v === undefined) return undefined;
      if (typeof v !== 'string' || v.length > 200) return null;
      return v.trim() === '' ? undefined : v.trim();
    };
    const by = one('by') ?? 'day';
    const appId = one('app');
    const platform = one('platform');
    if (by !== 'day' && by !== 'build') {
      return res.status(400).json({ error: 'by must be day or build' });
    }
    if (appId === null || platform === null) {
      return res.status(400).json({ error: 'app and platform must each be given once' });
    }
    if (platform !== undefined && platform !== 'android' && platform !== 'ios') {
      return res.status(400).json({ error: 'platform must be android or ios' });
    }
    try {
      const filter = runFilterFromQuery(req.query as Record<string, unknown>);
      if (by === 'day') {
        // Per day needs a range, as the summary's chart does: 30 days unless asked.
        const until = filter.until ?? new Date();
        const since = filter.since ?? new Date(until.getTime() - 30 * 86_400_000);
        if (until.getTime() - since.getTime() > MAX_TREND_DAYS * 86_400_000) {
          return res
            .status(400)
            .json({ error: `a trend by day covers at most ${MAX_TREND_DAYS} days` });
        }
        filter.since = since;
      }
      res.json(
        await performance.trends(
          req.principal!.orgId,
          { ...filter, scope: await scopeOf(req) },
          { by, appId, platform },
        ),
      );
    } catch (err: any) {
      if (err instanceof RunFilterError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: 'internal error' });
    }
  });

  // What a listing shows, as a file: never the capabilities a session was started with.
  router.get('/export', async (req, res) => {
    const runs = live?.runs;
    if (!runs) return res.status(503).json({ error: 'not configured' });
    const format = req.query.format ?? 'csv';
    if (format !== 'csv' && format !== 'json') {
      return res.status(400).json({ error: 'format must be csv or json' });
    }
    try {
      const filter = runFilterFromQuery(req.query as Record<string, unknown>);
      const { sessions: rows, truncated } = await runs.export(req.principal!.orgId, {
        ...filter,
        scope: await scopeOf(req),
      });
      res.set({
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${exportFileName(filter.build, format, new Date())}"`,
        'X-Xenon-Truncated': String(truncated),
      });
      if (format === 'csv') {
        res.type('text/csv; charset=utf-8').send(sessionsCsv(rows));
      } else {
        res.json({ sessions: rows, truncated });
      }
    } catch (err: any) {
      if (err instanceof RunFilterError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Only the caller's own: an unkept manual session is listed nowhere else, to no one else. A
  // fixed path, so team visibility's `sessionId` check does not apply; nothing hidden is shown.
  router.get('/recent-manual', async (req, res) => {
    const runs = live?.runs;
    const manual = live?.manual;
    if (!runs || !manual) return res.status(503).json({ error: 'not configured' });
    try {
      const p = req.principal!;
      const rows = await runs.recentManual(p.orgId, p.actor, manual.graceMs);
      res.set('Cache-Control', 'no-store').json({
        sessions: rows.map((s) => ({ ...s, purgeAt: manual.purgeAt(s.endedAt) })),
        // The configured grace, so the dashboard can say how long an unkept session stays.
        graceHours: manual.graceMs / 3_600_000,
      });
    } catch {
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/', canCreate, async (req, res) => {
    try {
      const body = req.body ?? {};
      const waitMs = optionalNumber(body.waitMs);
      const outcome = await sessions.create(req.principal!, body.capabilities ?? {}, {
        ttlMs: optionalNumber(body.ttlMs),
        queueTimeoutMs: optionalNumber(body.queueTimeoutMs),
        priority: optionalNumber(body.priority),
        waitMs: waitMs === undefined ? undefined : Math.min(waitMs, MAX_WAIT_MS),
        // Unreadable trace context is no context, never a refusal (ADR-0040).
        trace: { traceparent: req.headers.traceparent, tracestate: req.headers.tracestate },
        // The dashboard's take control; only `true` asks, so a stray value is a test session.
        manual: body.manual === true,
      });
      res.status(HTTP_STATUS[outcome.status]).json(outcome);
    } catch (err: any) {
      if (err instanceof ManualNotAllowedError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      if (err instanceof ReservationOwnerError || err instanceof PoolAccessError) {
        return res.status(403).json({ error: err.message });
      }
      if (err instanceof TeamRequiredError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      if (err instanceof SelectorError) {
        return res.status(400).json({ error: 'invalid_selector', message: err.message });
      }
      if (err instanceof SdkLeaseError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:sessionId', async (req, res) => {
    try {
      // Another organisation's session answers 404, like an unknown one.
      const outcome = await sessions.get(req.params.sessionId, req.principal!.orgId);
      if (!outcome) return res.status(404).json({ error: 'unknown session' });
      res.json(outcome);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Readable like the session itself: a viewer can follow a run (docs/adr/0026).
  router.get('/:sessionId/commands', async (req, res) => {
    if (!timeline) {
      return res.status(503).json({ error: 'timeline_unavailable', message: 'not configured' });
    }
    const after = req.query.after === undefined ? undefined : Number(req.query.after);
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    if (after !== undefined && (!Number.isInteger(after) || after < -1)) {
      return res.status(400).json({ error: 'after must be a whole number' });
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return res.status(400).json({ error: 'limit must be a positive whole number' });
    }
    try {
      const page = await timeline.list(req.principal!.orgId, req.params.sessionId, {
        after,
        limit,
      });
      if (!page) return res.status(404).json({ error: 'unknown session' });
      res.json(page);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // CPU and memory samples (docs/adr/0035), readable like the commands: a viewer follows a run.
  router.get('/:sessionId/metrics', async (req, res) => {
    const metrics = live?.metrics;
    if (!metrics) {
      return res.status(503).json({ error: 'metrics_unavailable', message: 'not configured' });
    }
    const after = req.query.after === undefined ? undefined : Number(req.query.after);
    if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
      return res.status(400).json({ error: 'after must be a time in epoch milliseconds' });
    }
    try {
      const view = await metrics.read(req.principal!.orgId, req.params.sessionId, after);
      if (!view) return res.status(404).json({ error: 'unknown session' });
      // Its limits and how it did against them; null when it asked for none and is not rolled up.
      const performance =
        (await live?.performance?.verdictOf(req.principal!.orgId, req.params.sessionId)) ?? null;
      res.json({ ...view, performance });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // App crashes and ANRs (docs/adr/0058). Their summaries are the app's own log text, so they are
  // read like the device log: with artifacts:read.
  router.get('/:sessionId/crashes', requirePermission('artifacts:read'), async (req, res) => {
    const crashes = live?.crashes;
    if (!crashes) {
      return res.status(503).json({ error: 'crashes_unavailable', message: 'not configured' });
    }
    try {
      const orgId = req.principal!.orgId;
      if (!(await sessions.creatorOf(req.params.sessionId, orgId))) {
        return res.status(404).json({ error: 'unknown session' });
      }
      res.json({ crashes: await crashes.list(orgId, req.params.sessionId) });
    } catch {
      // Never the error's text: a database error may quote what it was reading.
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });

  // Why it failed (docs/adr/0036): its category and likely cause, readable like its commands.
  router.get('/:sessionId/failure', async (req, res) => {
    const failures = live?.failures;
    if (!failures) {
      return res.status(503).json({ error: 'failures_unavailable', message: 'not configured' });
    }
    try {
      const view = await failures.read(req.principal!.orgId, req.params.sessionId);
      if (!view) return res.status(404).json({ error: 'unknown session' });
      res.json(view);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // One ZIP of the session's evidence (docs/adr/0036). A POST: it is built, audited and streamed.
  router.post('/:sessionId/bug-report', requirePermission('artifacts:read'), async (req, res) => {
    const bugReports = live?.bugReports;
    if (!bugReports) {
      return res.status(503).json({ error: 'bug_reports_unavailable', message: 'not configured' });
    }
    try {
      const { mode, windowSec } = parseBugReportQuery(req.query as Record<string, unknown>);
      // Taken before preparing: preparing reads and rebuilds recording indexes, which is the
      // costly part, so it is bounded by the same two slots as the streaming.
      const release = bugReports.slots.take();
      if (!release) {
        return res.status(429).json({ error: 'busy', message: 'retry shortly' });
      }
      try {
        const report = await bugReports.prepare({
          orgId: req.principal!.orgId,
          sessionId: req.params.sessionId,
          mode,
          windowSec,
          hidden: hiddenKindsFor(req.principal!),
        });
        zipHeaders(res, report.fileName);
        await report.write(res);
      } finally {
        release();
      }
    } catch (err: any) {
      // After the first byte a failure is a broken download (writeZip destroys it).
      if (res.headersSent) return;
      if (err instanceof BugReportError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      res.status(500).json({ error: err.message });
    }
  });

  // The recording as one timeline, and its marks and bookmarks (docs/adr/0037). Reading needs
  // what watching the recording needs; writing needs that and sessions:create.
  const canWatch = requirePermission('artifacts:read');
  const marksOf = (res: Response) => {
    const marks = live?.marks;
    if (!marks) res.status(503).json({ error: 'marks_unavailable', message: 'not configured' });
    return marks;
  };
  const markFailure = (res: Response, err: any) =>
    err instanceof MarkError
      ? res.status(err.status).json({ error: err.code, message: err.message })
      : res.status(500).json({ error: err.message });

  router.get('/:sessionId/recording', canWatch, async (req, res) => {
    const marks = marksOf(res);
    if (!marks) return;
    try {
      res.json(await marks.read(req.principal!.orgId, req.params.sessionId));
    } catch (err: any) {
      markFailure(res, err);
    }
  });

  router.post('/:sessionId/marks', canWatch, canCreate, async (req, res) => {
    const marks = marksOf(res);
    if (!marks) return;
    try {
      const p = req.principal!;
      res
        .status(201)
        .json(await marks.addMark(p.orgId, p.actor, req.params.sessionId, req.body ?? {}, p));
    } catch (err: any) {
      markFailure(res, err);
    }
  });

  router.post('/:sessionId/marks/clear', canWatch, canCreate, async (req, res) => {
    const marks = marksOf(res);
    if (!marks) return;
    try {
      const cleared = await marks.clearMarks(
        req.principal!.orgId,
        req.params.sessionId,
        req.body?.at,
      );
      res.json({ cleared });
    } catch (err: any) {
      markFailure(res, err);
    }
  });

  router.post('/:sessionId/bookmarks', canWatch, canCreate, async (req, res) => {
    const marks = marksOf(res);
    if (!marks) return;
    try {
      const p = req.principal!;
      res
        .status(201)
        .json(
          await marks.addBookmark(
            p.orgId,
            p.actor,
            req.params.sessionId,
            req.body ?? {},
            'user',
            p,
          ),
        );
    } catch (err: any) {
      markFailure(res, err);
    }
  });

  for (const what of ['mark', 'bookmark'] as const) {
    router.delete(`/:sessionId/${what}s/:id`, canWatch, canCreate, async (req, res) => {
      const marks = marksOf(res);
      if (!marks) return;
      try {
        const p = req.principal!;
        await marks.remove(
          p.orgId,
          p.actor,
          req.params.sessionId,
          what,
          req.params.id,
          actsOnOthersSessions(p),
        );
        res.status(204).end();
      } catch (err: any) {
        markFailure(res, err);
      }
    });
  }

  // The recording, marks, bookmarks and timeline in one ZIP (docs/adr/0037).
  router.post('/:sessionId/proof-bundle', canWatch, async (req, res) => {
    const bundles = live?.proofBundles;
    if (!bundles) {
      return res
        .status(503)
        .json({ error: 'proof_bundles_unavailable', message: 'not configured' });
    }
    await bundles.serve(req, res, { sessionIds: [req.params.sessionId] });
  });

  // A part of the recording with its marks and bookmark labels burned in (docs/adr/0048).
  router.get('/:sessionId/recording/burned', canWatch, async (req, res) => {
    const burnIn = live?.burnIn;
    if (!burnIn) {
      return res
        .status(501)
        .json({ error: 'burn_in_unavailable', message: 'burn-in is not configured' });
    }
    await burnIn.serve(req, res, req.params.sessionId);
  });

  // Start or stop recording mid-session (docs/adr/0048): the session's creator, while it holds
  // its device, like input.
  for (const what of ['start', 'stop'] as const) {
    router.post(`/:sessionId/recording/${what}`, canControl, async (req, res) => {
      const control = live?.recordingControl;
      if (!control) {
        return res.status(503).json({ error: 'recording_unavailable', message: 'not configured' });
      }
      try {
        res.json(await control[what]({ principal: req.principal! }, req.params.sessionId, 'api'));
      } catch (err: any) {
        if (err instanceof RecordingControlError) {
          return res.status(err.status).json({ error: err.code, message: err.message });
        }
        res.status(500).json({ error: err.message });
      }
    });
  }

  router.post('/:sessionId/renew', canCreate, async (req, res) => {
    try {
      const orgId = req.principal!.orgId;
      if (!(await mayAct(req, res))) return;
      const expiresAt = await sessions.renew(
        req.params.sessionId,
        orgId,
        optionalNumber(req.body?.ttlMs),
      );
      if (!expiresAt) return res.status(409).json({ error: 'lease is no longer held' });
      res.json({ sessionId: req.params.sessionId, expiresAt });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Only the tester keeps their manual session: an admin may watch, control and end it, never
  // turn it into history (session.keep is audited by ManualSessions).
  router.post('/:sessionId/keep', canCreate, async (req, res) => {
    const manual = live?.manual;
    if (!manual) {
      return res.status(503).json({ error: 'keep_unavailable', message: 'not configured' });
    }
    try {
      const p = req.principal!;
      const result = await manual.keep(p, req.params.sessionId, 'keep');
      if (result === null) return res.status(404).json({ error: 'unknown session' });
      if (result === 'not_manual') return res.status(409).json({ error: 'not_manual' });
      // Kept now or before: the stored reason and time, never the ones asked for now.
      const kept = await manual.keptOf(req.params.sessionId, p.orgId);
      if (!kept) return res.status(404).json({ error: 'unknown session' });
      res.json({ kept: true, keptReason: kept.keptReason, keptAt: kept.keptAt.toISOString() });
    } catch (err) {
      if (err instanceof NotSessionCreatorError) {
        return res.status(403).json({ error: err.code, message: err.message });
      }
      log.error(`Keeping session ${req.params.sessionId} failed: ${(err as Error)?.message}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Bound to the session's creator like every other session action (auth/sessionOwnership.ts).
  router.post('/:sessionId/screenshots', canControl, async (req, res) => {
    if (!screenshots) {
      return res.status(503).json({ error: 'screenshots_unavailable', message: 'not configured' });
    }
    try {
      const shot = await screenshots.take(req.principal!, req.params.sessionId);
      res.status(201).json(shot);
    } catch (err: any) {
      if (err instanceof ScreenshotError) {
        return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Bound to the session's creator, like screenshots; cleanup puts every setting back.
  router.post('/:sessionId/device-config', canControl, async (req, res) => {
    if (!deviceConfig) {
      return res
        .status(503)
        .json({ error: 'device_config_unavailable', message: 'not configured' });
    }
    try {
      const applied = await deviceConfig.configure(req.principal!, req.params.sessionId, req.body);
      res.json(applied);
    } catch (err: any) {
      if (err instanceof DeviceConfigError) {
        return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  // A held device's network (docs/adr/0032, amended): bound like device-config; cleanup puts the
  // radios back.
  router.post('/:sessionId/network', canControl, async (req, res) => {
    const control = live?.networkControl;
    if (!control) {
      return res
        .status(503)
        .json({ error: 'network_control_unavailable', message: 'not configured' });
    }
    try {
      res.json(await control.change(req.principal!, req.params.sessionId, req.body));
    } catch (err: any) {
      if (err instanceof NetworkControlError) {
        return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Bound to the session's lease and creator like input: clipboards hold passwords and codes.
  router.get('/:sessionId/clipboard', canControl, async (req, res) => {
    const clipboard = live?.clipboard;
    if (!clipboard) {
      return res.status(503).json({ error: 'clipboard_unavailable', message: 'not configured' });
    }
    try {
      const read = await clipboard.read(req.principal!, req.params.sessionId);
      res.set('Cache-Control', 'no-store').json(read);
    } catch (err: any) {
      if (err instanceof ClipboardError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  // The live network view (DBG-009, ADR-0034): polled, bound like the clipboard. The traffic goes
  // to the caller only, never into a cache.
  const networkFailure = (res: Response, err: unknown) => {
    if (err instanceof NetworkLiveError) {
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    res.status(500).json({ error: 'internal error' });
  };
  router.get('/:sessionId/network/requests', canControl, async (req, res) => {
    const network = live?.network;
    if (!network) {
      return res.status(503).json({ error: 'network_live_unavailable', message: 'not configured' });
    }
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    const limit = req.query.limit === undefined ? 200 : Number(req.query.limit);
    if (
      !Number.isSafeInteger(since) ||
      since < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIVE_LIMIT
    ) {
      return res.status(400).json({
        error: 'invalid_cursor',
        message: `since is a whole number of 0 or more, limit 1 to ${MAX_LIVE_LIMIT}`,
      });
    }
    try {
      const page = await network.list(req.principal!, req.params.sessionId, { since, limit });
      res.set('Cache-Control', 'no-store').json(page);
    } catch (err) {
      networkFailure(res, err);
    }
  });
  router.get('/:sessionId/network/requests/:requestId', canControl, async (req, res) => {
    const network = live?.network;
    if (!network) {
      return res.status(503).json({ error: 'network_live_unavailable', message: 'not configured' });
    }
    try {
      const entry = await network.entry(req.principal!, req.params.sessionId, req.params.requestId);
      res.set('Cache-Control', 'no-store').json({ entry });
    } catch (err) {
      networkFailure(res, err);
    }
  });

  // A streamed response rather than a WebSocket, so it goes through the same sign-in, CSRF-free
  // GET and permission checks as every route; a share link's token never reaches it.
  router.get('/:sessionId/device-log/live', canControl, async (req, res) => {
    const deviceLogs = live?.deviceLogs;
    if (!deviceLogs) {
      return res.status(503).json({ error: 'device_logs_unavailable', message: 'not configured' });
    }
    let view;
    try {
      const filter = filterFromQuery(req.query as Record<string, unknown>);
      view = await deviceLogs.open(
        req.principal!,
        req.params.sessionId,
        filter,
        extractCredential(req),
      );
    } catch (err: any) {
      if (err instanceof DeviceLogError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: 'internal error' });
    }
    if (req.destroyed || res.writableEnded) return view.close('viewer left');
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      // Proxies that buffer would hold lines back until the view ends.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.on('close', () => view.close('viewer left'));
    view.start({
      send: (event: LiveLogEvent) => {
        if (res.writableEnded || res.destroyed) return false;
        res.write(JSON.stringify(event) + '\n');
        return res.writableLength <= MAX_VIEWER_BUFFER_BYTES;
      },
      close: () => {
        if (!res.writableEnded) res.end();
      },
    });
  });

  // The live inspector attached to a running test (ADR-0042, amended 2026-11-29): reads only.
  // Who may is the service's rule (the creator, or an admin with devices:control), so no
  // permission is named here; each answer is never cached.
  const inspect =
    (run: (s: SessionInspector, req: Request) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const inspector = live?.inspector;
      res.setHeader('Cache-Control', 'no-store');
      if (!inspector) {
        return res.status(503).json({ error: 'inspector_unavailable', message: 'not configured' });
      }
      try {
        res.json(await run(inspector, req));
      } catch (err: any) {
        if (err instanceof InspectError) {
          if (err.status === 429) {
            res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))));
          }
          return res.status(err.status).json({ error: err.code, message: err.message });
        }
        res.status(500).json({ error: err.message });
      }
    };
  router.get(
    '/:sessionId/inspect/source',
    inspect((s, req) => s.source(req.principal!, req.params.sessionId)),
  );
  router.get(
    '/:sessionId/inspect/window',
    inspect((s, req) => s.window(req.principal!, req.params.sessionId)),
  );
  router.post(
    '/:sessionId/inspect/find',
    inspect((s, req) => s.find(req.principal!, req.params.sessionId, req.body ?? {})),
  );

  // The tests the session served, readable like the session itself (a viewer follows a run).
  router.get('/:sessionId/test-cases', async (req, res) => {
    const reads = live?.testCaseReads;
    if (!reads) {
      return res.status(503).json({ error: 'test_cases_unavailable', message: 'not configured' });
    }
    try {
      const testCases = await reads.forSession(
        req.principal!.orgId,
        req.params.sessionId,
        await scopeOf(req),
      );
      if (!testCases) return res.status(404).json({ error: 'unknown session' });
      res.json({ testCases });
    } catch (err: any) {
      log.error(
        `Reading the tests of session ${req.params.sessionId} failed: ${err?.code ?? 'error'}`,
      );
      res.status(500).json({ error: 'internal error' });
    }
  });

  // A test inside a session (as `xenon: startTest` / `endTest`): the session's creator, or a role
  // that acts on others' sessions, while it runs. A manual session is never a test case.
  router.post('/:sessionId/test-cases/start', canCreate, async (req, res) => {
    try {
      // Who may act first: an unknown or hidden session answers the same either way.
      if (!(await mayAct(req, res))) return;
      const testCases = live?.testCases;
      if (!testCases) {
        return res.status(503).json({ error: 'test_cases_unavailable', message: 'not configured' });
      }
      const ref = testRefFromArgs(req.body ?? null);
      if (typeof ref === 'string') return res.status(400).json({ error: ref });
      const opened = await testCases.openWindow(req.principal!.orgId, req.params.sessionId, ref);
      if ('refused' in opened) {
        // The request exists (checked above): no history row yet means it has not started.
        const code = opened.refused === 'unknown_session' ? 'not_running' : opened.refused;
        return res.status(409).json({ error: code });
      }
      res.json({ testCaseId: opened.testCaseId });
    } catch (err: any) {
      log.error(
        `Starting a test on session ${req.params.sessionId} failed: ${err?.code ?? 'error'}`,
      );
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.post('/:sessionId/test-cases/end', canCreate, async (req, res) => {
    try {
      // Who may act first: an unknown or hidden session answers the same either way.
      if (!(await mayAct(req, res))) return;
      const testCases = live?.testCases;
      if (!testCases) {
        return res.status(503).json({ error: 'test_cases_unavailable', message: 'not configured' });
      }
      const verdict = endVerdictFromArgs(req.body ?? null);
      if (typeof verdict === 'string') return res.status(400).json({ error: verdict });
      const orgId = req.principal!.orgId;
      const sessionId = req.params.sessionId;
      const closed = await testCases.closeWindow(orgId, sessionId, verdict);
      if (closed) return res.json({ testCaseId: closed.testCaseId });
      // Nothing was open. The session's end closes an open test, so read why only now.
      const state = await testCases.sessionState(orgId, sessionId);
      const code =
        state === 'running' ? 'no_open_test' : state === 'manual' ? 'manual' : 'not_running';
      res.status(409).json({ error: code });
    } catch (err: any) {
      log.error(`Ending a test on session ${req.params.sessionId} failed: ${err?.code ?? 'error'}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.delete('/:sessionId', canCreate, async (req, res) => {
    try {
      if (!(await mayAct(req, res))) return;
      const orgId = req.principal!.orgId;
      const sessionId = req.params.sessionId;
      // ?result=failed&reason=... lets a test runner record its outcome in session history.
      let result: 'success' | 'failed' = req.query.result === 'failed' ? 'failed' : 'success';
      let reason = typeof req.query.reason === 'string' ? req.query.reason : 'ended_by_client';
      // A result the caller names always stands; else a test that said it failed fails the run.
      if (req.query.result === undefined && (await failedByTest(orgId, sessionId))) {
        result = 'failed';
        reason = 'test_failed';
      }
      const ended = await sessions.end(sessionId, orgId, reason, result);
      res.status(ended ? 204 : 404).end();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
