/**
 * Why a v1 session failed (docs/adr/0036): its category, from its end reason and its newest failed
 * commands, and (when an AI provider is configured) a likely cause. Runs after the session's
 * failed end is committed, off the request that ended it; bounded, one run per session at a time,
 * and never fails anything.
 *
 * A crash or ANR of the session's app the Node saw (docs/adr/0058) files it under APP_CRASH or
 * APP_NOT_RESPONDING instead, unless the Hub ended it itself; one arriving after the failure was
 * filed re-files it (`refile`), without asking for a new likely cause.
 */
import { createLogger } from '@xenon-device-management/core';
import {
  categorizeFailure,
  categorizeWithCrashes,
  keepsHubCategory,
  type CommandError,
  type CrashFact,
} from './failureCategories';
import type { SessionCrashRow } from '../session/SessionCrashService';

const log = createLogger('FailureAnalysis');

/** Failed commands read, newest first, as the plugin does. */
const FAILED_COMMANDS = 5;
const MAX_CONCURRENT = 4;
const MAX_QUEUED = 200;

export interface FailureView {
  sessionId: string;
  status: string | null;
  reason: string | null;
  /** Null until analysed, and for a session that did not fail. */
  category: string | null;
  /** The provider's likely cause, plain text; null without one. */
  analysis: string | null;
  /** `off` when the organisation has no AI provider configured. */
  diagnosis: 'on' | 'off';
}

/** The likely-cause step, when one is configured (FailureDiagnosis). */
export interface Diagnoser {
  diagnose(sessionId: string, organizationId: string): Promise<void>;
  /** Whether the organisation gets likely causes; absent means always. */
  enabled?(organizationId: string): Promise<boolean>;
}

export class FailureAnalysis {
  private readonly db: any;
  private readonly flush: () => Promise<void>;
  private readonly diagnoser: Diagnoser | null;
  private readonly crashFiling: boolean;
  private readonly inFlight = new Set<string>();
  private readonly queue: string[] = [];
  private running = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(opts: {
    db: any;
    flushTimeline?: () => Promise<void>;
    diagnoser?: Diagnoser | null;
    /**
     * Whether a failure is also filed by the crashes the Nodes saw (docs/adr/0058); off, only the
     * rules file. Only a switch: the rows are read straight from `session_crashes` in the
     * filing's own transaction, under the lock SessionCrashService.record stores them under.
     */
    fileByCrashes?: boolean;
  }) {
    this.db = opts.db;
    this.flush = opts.flushTimeline ?? (async () => {});
    this.diagnoser = opts.diagnoser ?? null;
    this.crashFiling = opts.fileByCrashes ?? false;
  }

  /** Queue a failed session; returns at once. */
  submit(sessionId: string): void {
    if (this.inFlight.has(sessionId) || this.queue.includes(sessionId)) return;
    if (this.queue.length >= MAX_QUEUED) {
      log.warn(`Failure analysis queue full; ${sessionId} not analysed`);
      return;
    }
    this.queue.push(sessionId);
    this.pump();
  }

  /** Resolves once nothing is queued or running (tests, shutdown). */
  idle(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.running < MAX_CONCURRENT && this.queue.length > 0) {
      const id = this.queue.shift()!;
      this.running++;
      this.inFlight.add(id);
      this.analyse(id)
        .catch((err) => log.warn(`Failure analysis of ${id} failed: ${err?.message ?? err}`))
        .finally(() => {
          this.inFlight.delete(id);
          this.running--;
          this.pump();
          if (this.running === 0 && this.queue.length === 0) {
            for (const w of this.idleWaiters.splice(0)) w();
          }
        });
    }
  }

  /** Whether a likely cause is ever worked out on this Hub. */
  get diagnoses(): boolean {
    return this.diagnoser !== null;
  }

  /** A session's failure as stored; null for a session the organisation lacks. */
  async read(orgId: string, sessionId: string): Promise<FailureView | null> {
    const known = await this.db.sessionRequest.findFirst({
      where: { id: sessionId, organizationId: orgId, kind: 'session' },
      select: { id: true },
    });
    if (!known) return null;
    const row = await this.db.session.findFirst({
      where: { id: sessionId, organizationId: orgId },
      select: { status: true, failureReason: true, failureCategory: true, aiAnalysis: true },
    });
    return {
      sessionId,
      status: row?.status ?? null,
      reason: row?.failureReason ?? null,
      category: row?.failureCategory ?? null,
      analysis: row?.aiAnalysis ?? null,
      diagnosis: this.diagnoser && (await (this.diagnoser.enabled?.(orgId) ?? true)) ? 'on' : 'off',
    };
  }

  /** Category first, stored at once; then the likely cause, which may take a while. */
  async analyse(sessionId: string): Promise<string | null> {
    // The failing command may still be on its way into the timeline.
    await this.flush();
    const session = await this.db.session.findUnique({
      where: { id: sessionId },
      select: { status: true, failureReason: true, organizationId: true },
    });
    if (!session || session.status !== 'failed') return null;
    const rows: Array<{ error: string | null; message: string | null }> =
      await this.db.sessionCommand.findMany({
        where: {
          organizationId: session.organizationId,
          sessionId,
          kind: 'command',
          OR: [{ error: { not: null } }, { message: { not: null } }],
        },
        orderBy: { seq: 'desc' },
        take: FAILED_COMMANDS,
        select: { error: true, message: true },
      });
    const failed: CommandError[] = rows.map((r) => ({
      error: r.error ?? undefined,
      message: r.message ?? undefined,
    }));
    let category = categorizeFailure(session.failureReason ?? '', failed);
    await this.db.session.updateMany({
      where: { id: sessionId, status: 'failed' },
      data: { failureCategory: category },
    });
    // Crashes are read only after the category is stored, under the lock a crash is stored
    // under (`fileByCrashes`): one stored meanwhile is then either read here, or committed after
    // this filing and re-filed by its own listener (`refile`); a stale read never writes last.
    category = (await this.fileByCrashes(sessionId, session.failureReason)) ?? category;
    if (this.diagnoser) await this.diagnoser.diagnose(sessionId, session.organizationId);
    return category;
  }

  /**
   * A crash just stored for `sessionId` (SessionCrashService.onRecorded): re-files the session
   * when it already failed and was filed. Runs on the Node's crash queue, so it is a read and an
   * update only: no timeline flush, no likely cause, nothing from the crash logged.
   */
  async refile(sessionId: string, crash: Pick<SessionCrashRow, 'app'>): Promise<string | null> {
    if (crash.app !== true) return null;
    const session = await this.db.session.findUnique({
      where: { id: sessionId },
      select: { status: true, failureReason: true, failureCategory: true },
    });
    // Not failed, or not filed yet: the analysis to come reads this crash itself.
    if (!session || session.status !== 'failed' || session.failureCategory === null) return null;
    return this.fileByCrashes(sessionId, session.failureReason);
  }

  /**
   * Files a failed session under its earliest app crash, if any; the category written, or null.
   * The read and the write hold the per-session lock SessionCrashService.record stores a crash
   * under, so two filings (the analysis and a listener) never interleave, and none reads before
   * a crash being stored is committed and then writes after a filing that saw it.
   */
  private async fileByCrashes(sessionId: string, reason: string | null): Promise<string | null> {
    if (!this.crashFiling || keepsHubCategory(reason)) return null;
    return this.db.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`session_crashes:${sessionId}`}))`;
      const rows: any[] = await tx.sessionCrash.findMany({
        where: { sessionId },
        select: { id: true, kind: true, app: true, at: true },
      });
      const facts: CrashFact[] = rows.map((r) => ({
        id: String(r.id),
        kind: r.kind,
        app: r.app ?? null,
        at: r.at.getTime(),
      }));
      const category = categorizeWithCrashes(reason, '', facts);
      if (!category) return null;
      await tx.session.updateMany({
        where: { id: sessionId, status: 'failed', failureCategory: { not: null } },
        data: { failureCategory: category },
      });
      return category;
    });
  }
}
