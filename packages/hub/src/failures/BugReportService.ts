/**
 * A session's bug report (docs/adr/0036): one ZIP with what the Hub holds about the run, to attach
 * to a ticket. The Xenon plugin's format (`manifest.json`, `README.md`), filled from the v1 path's
 * own stores: the command timeline, the session's artifacts, CPU and memory, and its failure.
 *
 * Every read takes the organisation; an artifact kind the caller may not read is left out with a
 * warning, never fetched. No capabilities, no command bodies (the timeline never has them), and
 * no video cut: the Hub has no ffmpeg, so a slice names the recording and where the window is.
 */
import archiver from 'archiver';
import type { Writable } from 'stream';
import { createLogger } from '@xenon/core';
import type { AuditSink } from '../audit/AuditService';
import type { ArtifactService, ArtifactView } from '../artifacts/ArtifactService';
import type { CommandTimeline, TimelineView } from '../automation/CommandTimeline';
import type { SessionMetricsService } from '../session/SessionMetricsService';
import type { FailureAnalysis, FailureView } from './FailureAnalysis';

const log = createLogger('BugReport');

export const DEFAULT_WINDOW_SEC = 60;
export const MIN_WINDOW_SEC = 5;
export const MAX_WINDOW_SEC = 600;
/** Bytes of artifacts one report carries; what does not fit is named in `warnings`. */
export const MAX_REPORT_BYTES = 512 * 1024 * 1024;
const MAX_CONCURRENT = 2;
const SCREENSHOTS_MAX = 50;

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
  /** Writes the ZIP; resolves when it is finished or the client went away. */
  write(out: Writable): Promise<void>;
}

interface Window {
  startedAt: Date;
  endedAt: Date;
}

/** A failure screenshot is uploaded just after the command, so just after a session's end too. */
const ARTIFACT_GRACE_MS = 30_000;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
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
  private readonly audit: AuditSink | null;
  private readonly hubVersion: string;
  private running = 0;

  constructor(opts: {
    db: any;
    artifacts?: ArtifactService | null;
    timeline?: CommandTimeline | null;
    metrics?: SessionMetricsService | null;
    failures?: FailureAnalysis | null;
    audit?: AuditSink | null;
    hubVersion: string;
  }) {
    this.db = opts.db;
    this.artifacts = opts.artifacts ?? null;
    this.timeline = opts.timeline ?? null;
    this.metrics = opts.metrics ?? null;
    this.failures = opts.failures ?? null;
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
    if (this.running >= MAX_CONCURRENT) {
      throw new BugReportError(429, 'busy', 'bug reports are being built; retry shortly');
    }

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
    const video = files.find((a) => a.kind === 'video') ?? null;

    let budget = MAX_REPORT_BYTES;
    const take: Array<{ artifact: ArtifactView; path: string }> = [];
    const add = (artifact: ArtifactView, path: string) => {
      const size = Number(artifact.sizeBytes ?? 0);
      if (size > budget) {
        warnings.push(`${path} left out: the report is limited to ${MAX_REPORT_BYTES} bytes`);
        return;
      }
      budget -= size;
      take.push({ artifact, path });
    };
    shots.forEach((a, i) =>
      add(a, `screenshots/${String(i + 1).padStart(2, '0')}-${entryName(a.name ?? a.id)}`),
    );
    logs.forEach((a) => add(a, `device-log/${entryName(a.name ?? a.id)}`));
    har.forEach((a) => add(a, `network/${entryName(a.name ?? `${a.id}.har`)}`));
    let recording: Record<string, unknown> | null = null;
    if (video) {
      // No cut on the Hub: the whole file in full mode, and where the window is in it.
      const offsetSec = (window.startedAt.getTime() - start.getTime()) / 1000;
      recording = {
        artifactId: video.id,
        included: false,
        windowOffsetSec: Math.round(offsetSec * 10) / 10,
        windowDurationSec:
          Math.round((window.endedAt.getTime() - window.startedAt.getTime()) / 100) / 10,
      };
      if (req.mode === 'full') {
        add(video, `recording/${entryName(video.name ?? `${video.id}.mp4`)}`);
        recording.included = take.some((t) => t.artifact.id === video.id);
      } else {
        warnings.push(
          'the recording is not cut to the window: download it whole and seek to windowOffsetSec',
        );
      }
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
    const artifacts = this.artifacts;
    this.running++;
    let released = false;
    const release = () => {
      if (!released) this.running--;
      released = true;
    };
    await this.audit?.record({
      orgId: req.orgId,
      action: 'session.bug_report',
      target: { type: 'session', id: req.sessionId },
      detail: {
        mode: req.mode,
        windowSec: req.mode === 'slice' ? req.windowSec : null,
        files: take.length,
        network: take.some((t) => t.path.startsWith('network/')),
      },
    });

    return {
      fileName: `bugreport-${session.id}-${stamp}.zip`,
      write: async (out: Writable) => {
        const zip = archiver('zip', { zlib: { level: 6 } });
        let gone = false;
        out.on('close', () => {
          gone = true;
          zip.abort();
        });
        const done = new Promise<void>((resolve) => {
          out.on('close', resolve);
          out.on('finish', resolve);
          zip.on('error', (err) => {
            log.warn(`bug report for ${session.id} failed: ${err.message}`);
            resolve();
          });
        });
        zip.pipe(out);
        try {
          zip.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
          zip.append(readme, { name: 'README.md' });
          zip.append(JSON.stringify(commands, null, 2), { name: 'commands.json' });
          zip.append(commandsText, { name: 'commands.txt' });
          if (samples.length) {
            zip.append(JSON.stringify({ ...metrics, samples }, null, 2), { name: 'metrics.json' });
          }
          if (failure?.analysis) zip.append(failure.analysis, { name: 'ai-summary.txt' });
          for (const t of take) {
            if (gone) break;
            const stream = await artifacts!.open(req.orgId, t.artifact.id, req.hidden);
            if (stream) zip.append(stream as any, { name: t.path });
          }
          if (!gone) await zip.finalize();
          await done;
        } finally {
          release();
        }
      },
    };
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
