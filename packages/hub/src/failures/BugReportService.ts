/**
 * A session's bug report (docs/adr/0036): one ZIP with what the Hub holds about the run, to attach
 * to a ticket. The Xenon plugin's format (`manifest.json`, `README.md`), filled from the v1 path's
 * own stores: the command timeline, the session's artifacts, CPU and memory, its failure, and the
 * app crashes and ANRs the Node saw (`crashes.json`, docs/adr/0058: all of them in either mode, as
 * their times are the phone's clock, not the Hub's).
 *
 * Every read takes the organisation; an artifact kind the caller may not read is left out with a
 * warning, never fetched. No capabilities, no command bodies (the timeline never has them).
 *
 * The recording: every part in clock order in full mode; in slice mode, each part the window
 * touches cut in the Hub (`recordings/mp4Cut.ts`): a new index over the part's own bytes from the
 * keyframe at or before the window, read by ranges, never decoded. A part that cannot be cut is
 * named with where the window is in it, as before cutting existed, and never fails the report.
 */
import { Readable, type Writable } from 'stream';
import { createLogger } from '@xenon-device-management/core';
import { writeZip, ZipSlots, type ZipEntry } from '../artifacts/zipStream';
import type { AuditSink } from '../audit/AuditService';
import type { ArtifactService, ArtifactView } from '../artifacts/ArtifactService';
import type { CommandTimeline, TimelineView } from '../automation/CommandTimeline';
import type { SessionMetricsService } from '../session/SessionMetricsService';
import type { SessionCrashRow, SessionCrashService } from '../session/SessionCrashService';
import type { FailureAnalysis, FailureView } from './FailureAnalysis';
import { planCut, readIndex, type CutPlan } from '../recordings/mp4Cut';
import type { RecordingPart } from '../recordings/RecordingMarks';
import { placeIn } from '../recordings/ProofBundleService';

export const DEFAULT_WINDOW_SEC = 60;
export const MIN_WINDOW_SEC = 5;
export const MAX_WINDOW_SEC = 600;
/** Bytes of artifacts one report carries; what does not fit is named in `warnings`. */
export const MAX_REPORT_BYTES = 512 * 1024 * 1024;
const SCREENSHOTS_MAX = 50;
/** Recording parts a slice reads the index of; a window of 10 minutes spans one or two. */
const CUT_PARTS_MAX = 16;
/** Bytes of rebuilt indexes one report holds in memory; over it, a part is named uncut. */
export const MAX_CUT_HEADER_BYTES = 64 * 1024 * 1024;

export type BugReportMode = 'slice' | 'full';

export class BugReportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface BugReportRequest {
  orgId: string;
  sessionId: string;
  mode: BugReportMode;
  windowSec: number;
  /** Artifact kinds this caller may not read (`hiddenKindsFor`). */
  hidden: readonly string[];
}

/** What a stream of the report needs before the first byte is sent. */
export interface PreparedReport {
  fileName: string;
  entries: ZipEntry[];
  /** Writes the ZIP; resolves when it is finished or the client went away. */
  write(out: Writable): Promise<void>;
}

interface Window {
  startedAt: Date;
  endedAt: Date;
}

/** A failure screenshot is uploaded just after the command, so just after a session's end too. */
const ARTIFACT_GRACE_MS = 30_000;

const log = createLogger('BugReportService');

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const seconds = (ms: number) => Math.round(ms) / 1000;

/** One recording part as the manifest names it (`artifacts.recording.parts`). */
interface PartEntry {
  artifactId: string;
  sourceSha256: string;
  file: string | null;
  partStartedAt: string;
  approximate: boolean;
  cut: boolean;
  cutStartedAt: string | null;
  leadInSec: number | null;
  durationSec: number | null;
  included: boolean;
}

/** The cut file: its new index, then the part's own samples, which must all arrive. */
async function* cutBytes(
  header: Buffer,
  body: NodeJS.ReadableStream,
  length: number,
): AsyncGenerator<Buffer> {
  yield header;
  let n = 0;
  for await (const chunk of body as AsyncIterable<Buffer>) {
    n += chunk.length;
    yield chunk;
  }
  if (n !== length) throw new Error(`recording range ended after ${n} of ${length} bytes`);
}
const inWindow = (at: string | Date, w: Window) => {
  const t = typeof at === 'string' ? Date.parse(at) : at.getTime();
  return t >= w.startedAt.getTime() && t <= w.endedAt.getTime();
};

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

/** A name safe inside the archive: no directories, no control characters. */
const entryName = (name: string) =>
  name
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120) || 'file';

export class BugReportService {
  private readonly db: any;
  private readonly artifacts: ArtifactService | null;
  private readonly timeline: CommandTimeline | null;
  private readonly metrics: SessionMetricsService | null;
  private readonly failures: FailureAnalysis | null;
  private readonly crashes: Pick<SessionCrashService, 'list'> | null;
  private readonly audit: AuditSink | null;
  private readonly hubVersion: string;
  /** Reports being streamed; taken by the caller while one is written. */
  readonly slots = new ZipSlots(2);

  constructor(opts: {
    db: any;
    artifacts?: ArtifactService | null;
    timeline?: CommandTimeline | null;
    metrics?: SessionMetricsService | null;
    failures?: FailureAnalysis | null;
    crashes?: Pick<SessionCrashService, 'list'> | null;
    audit?: AuditSink | null;
    hubVersion: string;
  }) {
    this.db = opts.db;
    this.artifacts = opts.artifacts ?? null;
    this.timeline = opts.timeline ?? null;
    this.metrics = opts.metrics ?? null;
    this.failures = opts.failures ?? null;
    this.crashes = opts.crashes ?? null;
    this.audit = opts.audit ?? null;
    this.hubVersion = opts.hubVersion;
  }

  /** Everything is read before the response starts, so an error is still a plain HTTP answer. */
  async prepare(req: BugReportRequest): Promise<PreparedReport> {
    const known = await this.db.sessionRequest.findFirst({
      where: { id: req.sessionId, organizationId: req.orgId, kind: 'session' },
      select: { id: true },
    });
    const session = known
      ? await this.db.session.findFirst({ where: { id: req.sessionId, organizationId: req.orgId } })
      : null;
    // A legacy session, or another organisation's: as unknown.
    if (!session) throw new BugReportError(404, 'not_found', 'unknown session');

    const start: Date = session.startTime;
    const end: Date = session.endTime ?? new Date();
    const window: Window =
      req.mode === 'full'
        ? { startedAt: start, endedAt: end }
        : {
            startedAt: new Date(Math.max(start.getTime(), end.getTime() - req.windowSec * 1000)),
            endedAt: end,
          };
    const warnings: string[] = [];
    const graced: Window = {
      startedAt: window.startedAt,
      endedAt: new Date(window.endedAt.getTime() + ARTIFACT_GRACE_MS),
    };

    const timeline: TimelineView[] = this.timeline
      ? ((await this.timeline.list(req.orgId, req.sessionId, { limit: 1000 }))?.items ?? [])
      : [];
    const commands = timeline.filter((e) => inWindow(e.at, window));
    if (timeline.length >= 1000) warnings.push('only the first 1000 timeline entries were read');
    const failure: FailureView | null = this.failures
      ? await this.failures.read(req.orgId, req.sessionId)
      : null;
    const failedCommand = [...timeline]
      .reverse()
      .find((e) => e.kind === 'command' && (e.status ?? 0) >= 400);
    const metrics = this.metrics
      ? await this.metrics.read(req.orgId, req.sessionId).catch(() => null)
      : null;
    const samples = (metrics?.samples ?? []).filter((s) => inWindow(new Date(s.t), window));
    // A failed read leaves the crashes out with a warning, never fails the report; the error
    // is not named, as nothing a crash says is logged.
    const crashes: SessionCrashRow[] = this.crashes
      ? await this.crashes.list(req.orgId, req.sessionId).catch(() => {
          warnings.push('crashes.json left out: the crashes could not be read');
          return [];
        })
      : [];

    // The session's files this caller may read; restricted ones are named, not fetched.
    let files: ArtifactView[] = [];
    if (this.artifacts?.storageConfigured) {
      const all = await this.artifacts.list(req.orgId, { sessionId: req.sessionId, limit: 200 });
      for (const kind of new Set(all.map((a) => a.kind))) {
        if (req.hidden.includes(kind)) {
          warnings.push(`${kind} left out: it needs the devices:control permission`);
        }
      }
      files = all.filter((a) => !req.hidden.includes(a.kind));
    } else {
      warnings.push('this Hub has no artifact storage: no screenshots, logs or recording');
    }
    const shots = files
      .filter(
        (a) => a.kind === 'screenshot' && (req.mode === 'full' || inWindow(a.createdAt, graced)),
      )
      .slice(0, SCREENSHOTS_MAX);
    const logs = files.filter((a) => a.kind === 'device_log');
    const har = files.filter((a) => a.kind === 'network_capture');
    // Parts in clock order; an approximate one (no start from its Node) keeps upload order.
    const parts: RecordingPart[] = files
      .filter((a) => a.kind === 'video')
      .reverse()
      .map((a) => ({
        artifactId: a.id,
        name: a.name,
        startedAt: a.mediaStartedAt ?? start.toISOString(),
        approximate: !a.mediaStartedAt,
        sizeBytes: Number(a.sizeBytes ?? 0),
        sha256: a.sha256,
      }))
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));

    let budget = MAX_REPORT_BYTES;
    const take: Array<{
      path: string;
      open: () => Promise<NodeJS.ReadableStream | null>;
      store: boolean;
    }> = [];
    const add = (
      path: string,
      size: number,
      open: () => Promise<NodeJS.ReadableStream | null>,
      store = false,
    ): boolean => {
      if (size > budget) {
        warnings.push(`${path} left out: the report is limited to ${MAX_REPORT_BYTES} bytes`);
        return false;
      }
      budget -= size;
      take.push({ path, open, store });
      return true;
    };
    const whole = (id: string) => () => this.artifacts!.open(req.orgId, id, req.hidden);
    shots.forEach((a, i) =>
      add(
        `screenshots/${String(i + 1).padStart(2, '0')}-${entryName(a.name ?? a.id)}`,
        Number(a.sizeBytes ?? 0),
        whole(a.id),
        // A screenshot or a recording is compressed already.
        true,
      ),
    );
    logs.forEach((a) =>
      add(`device-log/${entryName(a.name ?? a.id)}`, Number(a.sizeBytes ?? 0), whole(a.id)),
    );
    har.forEach((a) =>
      add(`network/${entryName(a.name ?? `${a.id}.har`)}`, Number(a.sizeBytes ?? 0), whole(a.id)),
    );

    const listed: PartEntry[] = [];
    const entryOf = (p: RecordingPart): PartEntry => ({
      artifactId: p.artifactId,
      sourceSha256: p.sha256,
      file: null,
      partStartedAt: p.startedAt,
      approximate: p.approximate,
      cut: false,
      cutStartedAt: null,
      leadInSec: null,
      durationSec: null,
      included: false,
    });
    if (req.mode === 'full') {
      parts.forEach((p, i) => {
        const entry = entryOf(p);
        const path = `recording/part${i + 1}.mp4`;
        entry.included = add(path, p.sizeBytes, whole(p.artifactId), true);
        entry.file = entry.included ? path : null;
        listed.push(entry);
      });
    } else {
      // The parts the window may touch: each runs until the next one starts, or to the end. A
      // part whose start is a guess (approximate) may run anywhere, so it is always looked at.
      const touched = parts
        .map((p, i) => ({ p, n: i + 1, next: parts[i + 1] }))
        .filter(
          ({ p, next }) =>
            Date.parse(p.startedAt) < window.endedAt.getTime() &&
            (p.approximate || !next || Date.parse(next.startedAt) > window.startedAt.getTime()),
        );
      const uncut = (path: string, p: RecordingPart, entry: PartEntry, why: string) => {
        listed.push(entry);
        const offset = Math.max(0, window.startedAt.getTime() - Date.parse(p.startedAt));
        warnings.push(
          `${path} is not cut to the window (${why}): download artifact ${p.artifactId} ` +
            `whole and seek to ${Math.round(offset / 100) / 10} s`,
        );
      };
      // The last parts are nearest the failure: those are cut, any before them named.
      const skipped = Math.max(0, touched.length - CUT_PARTS_MAX);
      let headerBytes = 0;
      for (const [k, { p, n }] of touched.entries()) {
        const path = `recording/part${n}.mp4`;
        const entry = entryOf(p);
        if (k < skipped) {
          uncut(path, p, entry, `only the last ${CUT_PARTS_MAX} parts in the window are cut`);
          continue;
        }
        // A file that cannot be read or cut never fails the report. A store's error may name
        // its address, so the report says only that the read failed; the log has the detail.
        const cut = await this.planPartCut(req, p, window).catch(
          (err: any): { refused: string } => {
            log.warn(`session ${req.sessionId}: recording ${p.artifactId}: ${err?.message ?? err}`);
            return { refused: 'it could not be read' };
          },
        );
        // Wholly before the window: not in the slice. Unless its start is a guess (approximate),
        // when the window may well be in it after all.
        if (cut === null && !p.approximate) continue;
        if (cut === null || 'refused' in cut) {
          uncut(path, p, entry, cut === null ? 'its start time is not known' : cut.refused);
          continue;
        }
        if (headerBytes + cut.plan.header.length > MAX_CUT_HEADER_BYTES) {
          uncut(
            path,
            p,
            entry,
            `the report's cut indexes are limited to ${MAX_CUT_HEADER_BYTES} bytes`,
          );
          continue;
        }
        headerBytes += cut.plan.header.length;
        listed.push(entry);
        const { plan, timescale } = cut;
        const cutStart = Date.parse(p.startedAt) + (plan.startTicks * 1000) / timescale;
        entry.cut = true;
        entry.cutStartedAt = new Date(cutStart).toISOString();
        entry.leadInSec = seconds(Math.max(0, window.startedAt.getTime() - cutStart));
        entry.durationSec = seconds((plan.durationTicks * 1000) / timescale);
        entry.included = add(
          path,
          plan.size,
          async () => {
            const body = await this.artifacts!.openRange(
              req.orgId,
              p.artifactId,
              req.hidden,
              plan.mediaOffset,
              plan.mediaLength,
            );
            return body
              ? Readable.from(cutBytes(plan.header, body, plan.mediaLength), { objectMode: false })
              : null;
          },
          true,
        );
        entry.file = entry.included ? path : null;
        if (p.approximate) {
          warnings.push(`${path}: its start time is not known exactly, so the cut may be off`);
        }
      }
    }
    if (req.mode === 'slice' && parts.length && !listed.length) {
      warnings.push('the recording ended before the window: no part of it is in this report');
    }
    let recording: Record<string, unknown> | null = null;
    if (parts.length) {
      // Where the window starts, in the part that shows it; before the first frame, part 1's start.
      const at = placeIn(parts, window.startedAt.toISOString()) ?? { part: 1, offsetMs: 0 };
      recording = {
        artifactId: parts[at.part - 1]!.artifactId,
        included: listed.some((e) => e.included),
        windowOffsetSec: Math.round(at.offsetMs / 100) / 10,
        windowDurationSec:
          Math.round((window.endedAt.getTime() - window.startedAt.getTime()) / 100) / 10,
        parts: listed,
      };
    }

    const durationMs = end.getTime() - start.getTime();
    const manifest = {
      schemaVersion: '1.0',
      generatedAt: new Date().toISOString(),
      xenonVersion: this.hubVersion,
      mode: req.mode,
      window: {
        startedAt: window.startedAt.toISOString(),
        endedAt: window.endedAt.toISOString(),
        durationMs: window.endedAt.getTime() - window.startedAt.getTime(),
        requestedDurationMs: req.mode === 'slice' ? req.windowSec * 1000 : null,
      },
      session: {
        id: session.id,
        name: session.name ?? null,
        status: session.status,
        startedAt: iso(start),
        endedAt: iso(session.endTime),
        durationMs,
      },
      device: {
        udid: session.deviceUdid,
        platform: session.devicePlatform,
        name: session.deviceName,
        osVersion: session.deviceVersion,
      },
      failure: {
        reason: session.failureReason ?? null,
        category: failure?.category ?? session.failureCategory ?? null,
      },
      // The command that failed last, as the timeline holds it: never a body.
      lastCommand: failedCommand
        ? {
            commandId: failedCommand.id,
            name: failedCommand.name,
            detail: failedCommand.detail,
            status: failedCommand.status,
            error: failedCommand.error,
            message: failedCommand.message,
            at: failedCommand.at,
          }
        : null,
      artifacts: {
        commands: commands.length,
        screenshots: take.filter((t) => t.path.startsWith('screenshots/')).map((t) => t.path),
        logs: take.filter((t) => t.path.startsWith('device-log/')).map((t) => t.path),
        network: take.filter((t) => t.path.startsWith('network/')).map((t) => t.path),
        metrics: samples.length,
        crashes: crashes.length,
        recording,
        aiSummary: failure?.analysis ? 'ai-summary.txt' : null,
      },
      warnings,
    };

    const readme = [
      '# Xenon Bug Report',
      '',
      `- Session: ${session.name ? `${session.name} (${session.id})` : session.id}, ${session.status}, ${duration(durationMs)}`,
      `- Device: ${session.deviceName ?? session.deviceUdid}, ${session.devicePlatform} ${session.deviceVersion ?? ''}`.trimEnd(),
      `- Generated: ${manifest.generatedAt}`,
      `- Mode: ${req.mode === 'slice' ? `slice, the last ${req.windowSec} s` : 'full session'}`,
      '',
      '## Why it failed',
      '',
      session.failureReason
        ? `${session.failureReason}${manifest.failure.category ? ` (${manifest.failure.category})` : ''}`
        : '(no failure recorded)',
      '',
      '## AI summary',
      '',
      failure?.analysis ?? '(not available)',
      '',
      '## Last failed command',
      '',
      failedCommand
        ? `${failedCommand.name}${failedCommand.detail ? ` ${failedCommand.detail}` : ''}: ${failedCommand.status ?? ''} ${failedCommand.error ?? ''} ${failedCommand.message ?? ''} (command id ${failedCommand.id})`
            .replace(/\s+/g, ' ')
            .trim()
        : '(none)',
      '',
      '## Files',
      '',
      `- commands.json, commands.txt: ${commands.length} timeline entries in the window`,
      ...(samples.length ? [`- metrics.json: ${samples.length} CPU and memory samples`] : []),
      ...(crashes.length ? [`- crashes.json: ${crashes.length} app crashes and ANRs`] : []),
      ...take.map((t) => `- ${t.path}`),
      ...(warnings.length ? ['', '## Warnings', '', ...warnings.map((w) => `- ${w}`)] : []),
      '',
    ].join('\n');

    const commandsText = commands
      .map((e) =>
        [
          e.at,
          e.kind,
          e.name,
          e.detail ?? '',
          e.status ?? '',
          e.error ?? '',
          e.message ?? '',
          `${e.durationMs}ms`,
          e.id,
        ]
          .join('  ')
          .replace(/[\r\n]+/g, ' '),
      )
      .join('\n');

    const stamp = manifest.generatedAt.replace(/[:.]/g, '-');
    const entries: ZipEntry[] = [
      { name: 'manifest.json', text: JSON.stringify(manifest, null, 2) },
      { name: 'README.md', text: readme },
      { name: 'commands.json', text: JSON.stringify(commands, null, 2) },
      { name: 'commands.txt', text: commandsText },
      ...(samples.length
        ? [{ name: 'metrics.json', text: JSON.stringify({ ...metrics, samples }, null, 2) }]
        : []),
      // The route's own shape (GET /sessions/:id/crashes), oldest first.
      ...(crashes.length
        ? [{ name: 'crashes.json', text: JSON.stringify({ crashes }, null, 2) }]
        : []),
      ...(failure?.analysis ? [{ name: 'ai-summary.txt', text: failure.analysis }] : []),
      ...take.map((t) => ({ name: t.path, open: t.open, store: t.store })),
    ];
    await this.audit?.record({
      orgId: req.orgId,
      action: 'session.bug_report',
      target: { type: 'session', id: req.sessionId },
      detail: {
        mode: req.mode,
        windowSec: req.mode === 'slice' ? req.windowSec : null,
        files: take.length,
        network: take.some((t) => t.path.startsWith('network/')),
        recordingCut: listed.some((e) => e.cut && e.included),
      },
    });

    return {
      fileName: `bugreport-${session.id}-${stamp}.zip`,
      entries,
      write: (out: Writable) => writeZip(out, entries),
    };
  }

  /**
   * The cut of `part` to `window`, from its index read by ranges; null when the part holds none
   * of the window, a refusal when it is not a file the Hub can cut.
   */
  private async planPartCut(
    req: BugReportRequest,
    part: RecordingPart,
    window: Window,
  ): Promise<{ plan: CutPlan; timescale: number } | { refused: string } | null> {
    const read = async (offset: number, length: number) => {
      const bytes = await this.artifacts!.readRange(
        req.orgId,
        part.artifactId,
        req.hidden,
        offset,
        length,
      );
      if (!bytes) throw new Error('the recording is gone');
      return bytes;
    };
    const parsed = await readIndex(read, part.sizeBytes);
    if ('refused' in parsed) return parsed;
    const { index } = parsed;
    const ticks = (at: Date) =>
      ((at.getTime() - Date.parse(part.startedAt)) * index.timescale) / 1000;
    const plan = planCut(index, ticks(window.startedAt), ticks(window.endedAt));
    if (!plan || 'refused' in plan) return plan;
    return { plan, timescale: index.timescale };
  }
}

export function parseBugReportQuery(query: Record<string, unknown>): {
  mode: BugReportMode;
  windowSec: number;
} {
  const mode = query.mode;
  if (mode !== 'slice' && mode !== 'full') {
    throw new BugReportError(400, 'invalid_request', 'mode must be slice or full');
  }
  const raw = query.windowSec;
  const windowSec = raw === undefined ? DEFAULT_WINDOW_SEC : Number(raw);
  if (!Number.isInteger(windowSec) || windowSec < MIN_WINDOW_SEC || windowSec > MAX_WINDOW_SEC) {
    throw new BugReportError(
      400,
      'invalid_request',
      `windowSec must be a whole number from ${MIN_WINDOW_SEC} to ${MAX_WINDOW_SEC}`,
    );
  }
  return { mode, windowSec };
}
