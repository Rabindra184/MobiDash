/**
 * A proof bundle (docs/adr/0037): a session's or a session group's recordings, clean, with their
 * marks, bookmarks and command timeline as data on one clock, and each video's SHA-256 as the Hub
 * verified it at upload. The videos are as recorded (a copy with marks burned in is another
 * route, ADR-0048); every mark,
 * bookmark and command carries its offset into the part of the recording that shows it.
 */
import type { Request, Response } from 'express';
import type { AuditSink } from '../audit/AuditService';
import type { ArtifactService } from '../artifacts/ArtifactService';
import { hiddenKindsFor } from '../artifacts/ArtifactService';
import { writeZip, zipHeaders, ZipSlots, type ZipEntry } from '../artifacts/zipStream';
import type { CommandTimeline } from '../automation/CommandTimeline';
import {
  MarkError,
  type RecordingMarks,
  type RecordingPart,
  type RecordingView,
} from './RecordingMarks';

/** Bytes of video one bundle carries; what does not fit is named in `warnings`. */
export const MAX_BUNDLE_BYTES = 8 * 1024 ** 3;
const MAX_SESSIONS = 16;

/** Where `at` falls: the latest part that started at or before it, and how far into it. */
export function placeIn(
  parts: RecordingPart[],
  at: string,
): { part: number; offsetMs: number } | null {
  const t = Date.parse(at);
  let found: { part: number; offsetMs: number } | null = null;
  parts.forEach((p, i) => {
    const start = Date.parse(p.startedAt);
    if (start <= t) found = { part: i + 1, offsetMs: t - start };
  });
  return found;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ');

export class ProofBundleService {
  private readonly marks: RecordingMarks;
  private readonly artifacts: ArtifactService | null;
  private readonly timeline: CommandTimeline | null;
  private readonly audit: AuditSink | null;
  private readonly hubVersion: string;
  /** Group members, for a group bundle. */
  private readonly groupMembers: (
    orgId: string,
    groupId: string,
  ) => Promise<{ sessionId: string; role: string }[] | null>;
  readonly slots = new ZipSlots(2);

  constructor(opts: {
    marks: RecordingMarks;
    artifacts?: ArtifactService | null;
    timeline?: CommandTimeline | null;
    audit?: AuditSink | null;
    hubVersion: string;
    groupMembers: (
      orgId: string,
      groupId: string,
    ) => Promise<{ sessionId: string; role: string }[] | null>;
  }) {
    this.marks = opts.marks;
    this.artifacts = opts.artifacts ?? null;
    this.timeline = opts.timeline ?? null;
    this.audit = opts.audit ?? null;
    this.hubVersion = opts.hubVersion;
    this.groupMembers = opts.groupMembers;
  }

  /** The members of a group with their recordings, for the side-by-side view. */
  async readGroup(
    orgId: string,
    groupId: string,
  ): Promise<{ groupId: string; members: (RecordingView & { role: string })[] } | null> {
    const members = await this.groupMembers(orgId, groupId);
    if (!members) return null;
    const views = await Promise.all(
      members.map(async (m) => ({ ...(await this.marks.read(orgId, m.sessionId)), role: m.role })),
    );
    return { groupId, members: views };
  }

  /** Answer the request with the bundle of `sessionIds`, or of a group's members. */
  async serve(
    req: Request,
    res: Response,
    target: { sessionIds: string[] } | { groupId: string },
  ): Promise<void> {
    const p = req.principal!;
    try {
      let sessions: { sessionId: string; role: string | null }[];
      let groupId: string | null = null;
      if ('groupId' in target) {
        groupId = target.groupId;
        const members = await this.groupMembers(p.orgId, target.groupId);
        if (!members) throw new MarkError(404, 'not_found', 'unknown session group');
        sessions = members;
      } else {
        sessions = target.sessionIds.map((sessionId) => ({ sessionId, role: null }));
      }
      sessions = sessions.slice(0, MAX_SESSIONS);
      const views = await Promise.all(
        sessions.map(async (s) => ({
          ...(await this.marks.read(p.orgId, s.sessionId)),
          role: s.role,
        })),
      );
      const entries = await this.entries(p.orgId, views, groupId, hiddenKindsFor(p));
      const release = this.slots.take();
      if (!release) {
        res.status(429).json({ error: 'busy', message: 'retry shortly' });
        return;
      }
      await this.audit?.record({
        orgId: p.orgId,
        action: 'session.proof_bundle',
        target: groupId
          ? { type: 'session_group', id: groupId }
          : { type: 'session', id: sessions[0]!.sessionId },
        detail: { sessions: views.length, videos: entries.videos },
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      try {
        zipHeaders(res, `proof-${groupId ?? sessions[0]!.sessionId}-${stamp}.zip`);
        await writeZip(res, entries.list);
      } finally {
        release();
      }
    } catch (err: any) {
      if (res.headersSent) return;
      if (err instanceof MarkError) {
        res.status(err.status).json({ error: err.code, message: err.message });
      } else {
        res.status(500).json({ error: err.message });
      }
    }
  }

  private async entries(
    orgId: string,
    views: (RecordingView & { role: string | null })[],
    groupId: string | null,
    hidden: readonly string[],
  ): Promise<{ list: ZipEntry[]; videos: number }> {
    const warnings: string[] = [];
    const list: ZipEntry[] = [];
    let budget = MAX_BUNDLE_BYTES;
    let videos = 0;
    const sessions = [];
    const readme: string[] = [
      '# Xenon proof bundle',
      '',
      `Generated ${new Date().toISOString()} by Xenon ${this.hubVersion}.`,
      'Times are on the Hub clock. Each mark, bookmark and command says which recording part shows',
      'it and how far into that part (`part`, `offsetMs`). The videos are as recorded; marks are',
      'data, drawn by a player, not burned in. Check a video against `sha256` in manifest.json.',
      '',
    ];
    for (const v of views) {
      const dir = `sessions/${v.role ? `${v.role}-` : ''}${v.sessionId}`;
      const files = v.parts.map((part, i) => {
        const file = `${dir}/recording/part${i + 1}.mp4`;
        const size = part.sizeBytes;
        const fits = size <= budget && !hidden.includes('video');
        if (fits) {
          budget -= size;
          videos++;
          list.push({
            name: file,
            open: async () =>
              this.artifacts ? this.artifacts.open(orgId, part.artifactId, hidden) : null,
            store: true,
          });
        } else {
          warnings.push(`${file} left out: the bundle is limited to ${MAX_BUNDLE_BYTES} bytes`);
        }
        return { ...part, file: fits ? file : null };
      });
      if (v.parts.some((p) => p.approximate)) {
        warnings.push(
          `${dir}: the recording's start time is not known exactly; offsets are approximate`,
        );
      }
      const place = (at: string) => placeIn(v.parts, at);
      const marks = v.marks.map((m) => ({ ...m, ...place(m.at) }));
      const bookmarks = v.bookmarks.map((b) => ({ ...b, ...place(b.at) }));
      const timeline = this.timeline
        ? ((await this.timeline.list(orgId, v.sessionId, { limit: 1000 }))?.items ?? []).map(
            (e) => ({
              ...e,
              ...place(e.at),
            }),
          )
        : [];
      list.push({ name: `${dir}/marks.json`, text: JSON.stringify(marks, null, 2) });
      list.push({ name: `${dir}/bookmarks.json`, text: JSON.stringify(bookmarks, null, 2) });
      list.push({ name: `${dir}/timeline.json`, text: JSON.stringify(timeline, null, 2) });
      sessions.push({
        sessionId: v.sessionId,
        role: v.role,
        status: v.status,
        startedAt: v.startedAt,
        endedAt: v.endedAt,
        device: v.device,
        parts: files,
        marks: marks.length,
        bookmarks: bookmarks.length,
        timeline: timeline.length,
      });
      readme.push(
        `## ${v.role ? `${oneLine(v.role)}: ` : ''}${v.sessionId}`,
        '',
        `- Device: ${oneLine(v.device?.name ?? v.device?.udid ?? 'unknown')} (${v.device?.platform ?? '?'})`,
        `- ${v.status ?? 'unknown'}, ${v.startedAt ?? '?'} to ${v.endedAt ?? 'running'}`,
        `- Recording: ${files.length ? files.map((f) => f.file ?? '(left out)').join(', ') : 'none'}`,
        ...(bookmarks.length ? ['', 'Bookmarks:', ''] : []),
        ...bookmarks.map(
          (b) =>
            `- ${b.part ? `part ${b.part} @ ${(b.offsetMs! / 1000).toFixed(1)} s` : b.at}: ${oneLine(b.label)}${b.note ? ` (${oneLine(b.note)})` : ''}`,
        ),
        '',
      );
    }
    if (warnings.length) readme.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');
    const manifest = {
      schemaVersion: '1.0',
      kind: 'proof',
      generatedAt: new Date().toISOString(),
      xenonVersion: this.hubVersion,
      groupId,
      timeBase: 'Hub clock, ISO 8601',
      sessions,
      warnings,
    };
    // Data first, so a bundle cut short still says what it was.
    list.unshift(
      { name: 'manifest.json', text: JSON.stringify(manifest, null, 2) },
      { name: 'README.md', text: readme.join('\n') },
    );
    return { list, videos };
  }
}
