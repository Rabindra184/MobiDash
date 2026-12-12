/**
 * App crashes and ANRs of Appium sessions (docs/adr/0058): what Nodes send in `session.crash`,
 * kept one row each in `session_crashes`, and read back oldest first.
 *
 * A crash is believed only from the Node whose device the session holds (or held: an iPhone's
 * reports arrive after its uploads, which retry for up to 10 minutes, so an ended lease is
 * accepted for 15 minutes). The organisation comes from the Node's row, never from the message.
 * At most 50 per session. Nothing a crash says (its summary, its process) is ever logged.
 */
import { createLogger, type nodeProtocol } from '@xenon-device-management/core';
import { sessionAppPackage } from './SessionMetricsService';

const log = createLogger('session-crashes');

/** How long after its lease ends a session's crashes are still accepted. */
export const LATE_CRASH_MS = 15 * 60_000;
/** Crashes one session may have; the Node stops at the same number. */
export const MAX_CRASHES_PER_SESSION = 50;
export const MAX_SUMMARY_BYTES = 8192;
export const MAX_PROCESS_BYTES = 256;
const INT4_MAX = 2_147_483_647;

/** One crash as the Hub answers it. */
export interface SessionCrashRow {
  id: string;
  kind: 'crash' | 'anr';
  process: string;
  pid: number | null;
  /** Whether the process is the session's own app; null when the session names none. */
  app: boolean | null;
  /** Epoch ms, UTC, as the Node read it. */
  at: number;
  summary: string;
  source: 'logcat' | 'ios_crash_report';
  /** File name of the stored crash report (iPhone). */
  artifact: string | null;
}

export type CrashRecordedListener = (sessionId: string, row: SessionCrashRow) => unknown;

/**
 * Whether a crashed process is the session's app: the package or bundle id itself, or an Android
 * sub-process of it (`<package>:<name>`). Null when the session names no app.
 */
export function isSessionApp(process: string, app: string | null | undefined): boolean | null {
  if (!app) return null;
  return process === app || process.startsWith(`${app}:`);
}

/** At most `max` bytes of UTF-8, never splitting a character. */
export function cutBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  let end = max;
  // Back to the first byte of the character the cut would split.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** At most `max` bytes, cut after the last whole line that fits, else at a character. */
export function cutAtLine(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  const nl = buf.subarray(0, max + 1).lastIndexOf(0x0a);
  if (nl > 0) return buf.subarray(0, nl).toString('utf8');
  return cutBytes(text, max);
}

// Postgres text cannot hold NUL.
const withoutNul = (s: string) => s.split('\u0000').join('');

const rowOf = (r: any): SessionCrashRow => ({
  id: String(r.id),
  kind: r.kind,
  process: r.process,
  pid: r.pid ?? null,
  app: r.app ?? null,
  at: r.at.getTime(),
  summary: r.summary,
  source: r.source,
  artifact: r.artifact ?? null,
});

const SELECT = {
  id: true,
  kind: true,
  process: true,
  pid: true,
  app: true,
  at: true,
  summary: true,
  source: true,
  artifact: true,
} as const;

export class SessionCrashService {
  private readonly db: any;
  private readonly now: () => number;
  private readonly listeners: CrashRecordedListener[] = [];

  constructor(opts: { db: any; now?: () => number; onRecorded?: CrashRecordedListener }) {
    this.db = opts.db;
    this.now = opts.now ?? Date.now;
    if (opts.onRecorded) this.listeners.push(opts.onRecorded);
  }

  /**
   * Called with each crash once it is stored (Task 5 re-files a failed session from it). May be
   * registered after construction; a listener's failure never undoes the row.
   */
  onRecorded(listener: CrashRecordedListener): void {
    this.listeners.push(listener);
  }

  /** Stores the crash when the sending Node may report it; false when it is dropped. */
  async record(nodeId: string, crash: nodeProtocol.SessionCrashPayload): Promise<boolean> {
    if (crash.kind !== 'crash' && crash.kind !== 'anr') return false;
    if (crash.source !== 'logcat' && crash.source !== 'ios_crash_report') return false;
    if (typeof crash.session_id !== 'string' || !crash.session_id) return false;
    const at = new Date(crash.at);
    if (!Number.isFinite(crash.at) || Number.isNaN(at.getTime())) return false;
    const process = cutBytes(withoutNul(String(crash.process ?? '')), MAX_PROCESS_BYTES);
    if (!process) return false;
    const summary = cutAtLine(withoutNul(String(crash.summary ?? '')), MAX_SUMMARY_BYTES);
    const pid =
      Number.isInteger(crash.pid) && crash.pid! >= 0 && crash.pid! <= INT4_MAX ? crash.pid! : null;
    const artifact =
      typeof crash.artifact === 'string' && crash.artifact
        ? cutBytes(withoutNul(crash.artifact), 1024)
        : null;

    const node = await this.db.node.findUnique({
      where: { id: nodeId },
      select: { organizationId: true },
    });
    if (!node) return false;
    const organizationId: string = node.organizationId;
    // The lease of this session on one of this Node's devices; a session may have held another
    // Node's device before, so the Node is part of the query, not checked afterwards.
    const lease = await this.db.deviceLease.findFirst({
      where: {
        organizationId,
        kind: 'OWNERSHIP',
        ownerType: 'session',
        ownerId: crash.session_id,
        device: { nodeId, organizationId },
        OR: [{ state: 'ACTIVE' }, { releasedAt: { gte: new Date(this.now() - LATE_CRASH_MS) } }],
      },
      select: { device: { select: { platform: true } } },
    });
    if (!lease) return false;

    const request = await this.db.sessionRequest.findFirst({
      where: { id: crash.session_id, organizationId },
      select: { capabilities: true },
    });
    const caps =
      request?.capabilities && typeof request.capabilities === 'object'
        ? (request.capabilities as Record<string, unknown>)
        : {};
    const app = isSessionApp(process, sessionAppPackage(caps, lease.device?.platform ?? ''));

    // Count and insert under one per-session lock, so crashes arriving together stop at the cap.
    const stored: any = await this.db.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`session_crashes:${crash.session_id}`}))`;
      const count = await tx.sessionCrash.count({
        where: { organizationId, sessionId: crash.session_id },
      });
      if (count >= MAX_CRASHES_PER_SESSION) return null;
      return tx.sessionCrash.create({
        data: {
          organizationId,
          sessionId: crash.session_id,
          kind: crash.kind,
          process,
          pid,
          app,
          at,
          summary,
          source: crash.source,
          artifact,
        },
        select: SELECT,
      });
    });
    if (!stored) return false;
    const row = rowOf(stored);
    for (const listener of this.listeners) {
      try {
        await listener(crash.session_id, row);
      } catch (err: any) {
        log.warn(
          `a crash listener failed for session ${crash.session_id}: ${err?.name ?? 'error'}`,
        );
      }
    }
    return true;
  }

  /** A session's crashes, oldest first; empty for another organisation's session. */
  /** How many crashes and ANRs a session has, without reading what they say. */
  async countByKind(orgId: string, sessionId: string): Promise<{ crash: number; anr: number }> {
    const rows: { kind: string; _count: { _all: number } }[] = await this.db.sessionCrash.groupBy({
      by: ['kind'],
      where: { organizationId: orgId, sessionId },
      _count: { _all: true },
    });
    const of = (kind: string) => rows.find((r) => r.kind === kind)?._count._all ?? 0;
    return { crash: of('crash'), anr: of('anr') };
  }

  async list(orgId: string, sessionId: string): Promise<SessionCrashRow[]> {
    const rows: any[] = await this.db.sessionCrash.findMany({
      where: { organizationId: orgId, sessionId },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
      select: SELECT,
    });
    return rows.map(rowOf);
  }
}
