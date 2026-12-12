/**
 * Marks and bookmarks on a session's recording (docs/adr/0037), and the recording as one timeline:
 * its parts, each placed at its first frame on the Hub's clock, with the marks, bookmarks and the
 * command timeline on the same clock.
 *
 * A mark is a shape over the picture, in coordinates from 0 to 1, shown from `at` until `endAt`.
 * The stored video is never changed: the player and the proof bundle carry marks as data, and
 * `BurnIn.ts` draws them on a copy when asked (ADR-0048).
 */
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import type { Principal } from '../auth/principal';
import {
  MANUAL_NOT_KEPT_MESSAGE,
  ManualNotKeptError,
  type ManualSessions,
} from '../session/manualSessions';

const log = createLogger('RecordingMarks');

export const SHAPES = ['rect', 'circle', 'arrow', 'freehand', 'text'] as const;
export type Shape = (typeof SHAPES)[number];
export const MAX_MARKS_PER_SESSION = 2_000;
export const MAX_BOOKMARKS_PER_SESSION = 1_000;
export const MAX_POINTS = 2_000;
const MAX_TEXT = 200;
const MAX_LABEL = 120;
const MAX_NOTE = 1_000;
/** How far outside the session's own time a mark or bookmark may be placed. */
const SLACK_MS = 60_000;

export class MarkError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const bad = (message: string) => new MarkError(400, 'invalid_request', message);

export interface Actor {
  type: string;
  id: string;
}

export interface MarkInput {
  at: unknown;
  shape: unknown;
  geometry: unknown;
  color: unknown;
  text?: unknown;
}

export interface MarkView {
  id: string;
  at: string;
  endAt: string | null;
  shape: Shape;
  geometry: Geometry;
  color: string;
  text: string | null;
  createdBy: Actor;
}

export interface BookmarkView {
  id: string;
  at: string;
  label: string;
  note: string | null;
  source: 'test' | 'user';
  createdBy: Actor;
}

export interface RecordingPart {
  artifactId: string;
  name: string | null;
  /** The part's first frame on the Hub's clock. */
  startedAt: string;
  /** True when the Node did not say when it started: placed at the session's start. */
  approximate: boolean;
  sizeBytes: number;
  sha256: string;
}

export interface RecordingView {
  sessionId: string;
  /** The session group it ran in (ADR-0022), for the side-by-side view; null alone. */
  groupId: string | null;
  role: string | null;
  status: string | null;
  startedAt: string | null;
  endedAt: string | null;
  device: { udid: string | null; name: string | null; platform: string | null } | null;
  parts: RecordingPart[];
  marks: MarkView[];
  bookmarks: BookmarkView[];
}

/** x, y, w, h and points from 0 to 1 of the picture. */
export interface Geometry {
  x: number;
  y: number;
  w?: number;
  h?: number;
  points?: [number, number][];
}

const unit = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
/** Sizes and arrow deltas may point left or up. */
const span = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= -1 && v <= 1;

export function validMark(input: MarkInput): {
  shape: Shape;
  geometry: Geometry;
  color: string;
  text: string | null;
} {
  const shape = typeof input.shape === 'string' ? input.shape.toLowerCase() : '';
  if (!(SHAPES as readonly string[]).includes(shape)) {
    throw bad(`shape must be one of ${SHAPES.join(', ')}`);
  }
  if (typeof input.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.color)) {
    throw bad('color must be #RRGGBB');
  }
  const g = input.geometry as any;
  if (!g || typeof g !== 'object' || !unit(g.x) || !unit(g.y)) {
    throw bad('geometry needs x and y from 0 to 1');
  }
  const geometry: Geometry = { x: g.x, y: g.y };
  if (shape !== 'text') {
    if (!span(g.w) || !span(g.h)) throw bad('geometry needs w and h from -1 to 1');
    geometry.w = g.w;
    geometry.h = g.h;
  }
  if (shape === 'freehand') {
    if (!Array.isArray(g.points) || g.points.length < 2 || g.points.length > MAX_POINTS) {
      throw bad(`a freehand mark needs 2 to ${MAX_POINTS} points`);
    }
    if (
      !g.points.every(
        (p: unknown) => Array.isArray(p) && p.length === 2 && unit(p[0]) && unit(p[1]),
      )
    ) {
      throw bad('every point is [x, y] from 0 to 1');
    }
    geometry.points = g.points.map((p: number[]) => [p[0], p[1]] as [number, number]);
  }
  let text: string | null = null;
  if (input.text !== undefined && input.text !== null) {
    if (typeof input.text !== 'string') throw bad('text must be a string');
    text =
      input.text
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, MAX_TEXT) || null;
  }
  if (shape === 'text' && !text) throw bad('a text mark needs text');
  return { shape: shape as Shape, geometry, color: input.color.toLowerCase(), text };
}

function when(value: unknown): Date {
  const at = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) throw bad('at must be a time (ISO 8601 or epoch ms)');
  return at;
}

const oneLine = (v: unknown, max: number, what: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw bad(`${what} must be a string`);
  return (
    v
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, max) || null
  );
};

const markView = (r: any): MarkView => ({
  id: r.id,
  at: r.at.toISOString(),
  endAt: r.endAt ? r.endAt.toISOString() : null,
  shape: r.shape,
  geometry: r.geometry,
  color: r.color,
  text: r.text ?? null,
  createdBy: { type: r.createdByType, id: r.createdById },
});

const bookmarkView = (r: any): BookmarkView => ({
  id: r.id,
  at: r.at.toISOString(),
  label: r.label,
  note: r.note ?? null,
  source: r.source,
  createdBy: { type: r.createdByType, id: r.createdById },
});

export class RecordingMarks {
  private readonly db: any;
  private readonly audit: AuditSink | null;
  private readonly manual: Pick<ManualSessions, 'beforeStore'> | null;

  constructor(opts: {
    db: any;
    audit?: AuditSink | null;
    /** Nothing is stored under an unkept manual session; its tester's mark keeps it. */
    manual?: Pick<ManualSessions, 'beforeStore'> | null;
  }) {
    this.db = opts.db;
    this.audit = opts.audit ?? null;
    this.manual = opts.manual ?? null;
  }

  /**
   * Runs `insert` in one transaction with the manual-session rule for `caller`, so a keep and the
   * row it is kept for commit or roll back together. Without a caller (a test's own
   * `xenon: bookmark`, always a test session) the rule does not apply.
   */
  private async storing<T>(
    caller: Principal | undefined,
    sessionId: string,
    reason: 'mark' | 'bookmark',
    insert: (db: any) => Promise<T>,
  ): Promise<T> {
    const manual = this.manual;
    if (!manual || !caller) return insert(this.db);
    try {
      return await this.db.$transaction(async (tx: any) => {
        // Gone since the lookup: the purge sweep deleted it. Nothing is filed under its id.
        if (!(await manual.beforeStore(caller, sessionId, reason, tx))) {
          throw new MarkError(404, 'not_found', 'unknown session');
        }
        return insert(tx);
      });
    } catch (err) {
      if (err instanceof ManualNotKeptError) {
        throw new MarkError(409, err.code, MANUAL_NOT_KEPT_MESSAGE);
      }
      throw err;
    }
  }

  /** The session's history row, or 404 for a legacy session or another organisation's. */
  private async session(orgId: string, sessionId: string): Promise<any> {
    const known = await this.db.sessionRequest.findFirst({
      where: { id: sessionId, organizationId: orgId, kind: 'session' },
      select: { id: true, groupId: true, groupRole: true },
    });
    const row = known
      ? await this.db.session.findFirst({
          where: { id: sessionId, organizationId: orgId },
          select: {
            id: true,
            status: true,
            startTime: true,
            endTime: true,
            deviceUdid: true,
            deviceName: true,
            devicePlatform: true,
          },
        })
      : null;
    if (!row) throw new MarkError(404, 'not_found', 'unknown session');
    return { ...row, groupId: known.groupId ?? null, groupRole: known.groupRole ?? null };
  }

  /** A time within the session, give or take a minute. */
  private within(session: any, at: Date): Date {
    const start = session.startTime.getTime() - SLACK_MS;
    const end = (session.endTime ?? new Date()).getTime() + SLACK_MS;
    if (at.getTime() < start || at.getTime() > end) {
      throw bad('at is outside the session');
    }
    return at;
  }

  async addMark(
    orgId: string,
    actor: Actor,
    sessionId: string,
    input: MarkInput,
    /** The caller, for the manual-session rule (`ManualSessions.beforeStore`). */
    caller?: Principal,
  ): Promise<MarkView> {
    const session = await this.session(orgId, sessionId);
    const at = this.within(session, when(input.at));
    const mark = validMark(input);
    const row = await this.storing(caller, sessionId, 'mark', async (db) => {
      const count = await db.recordingMark.count({
        where: { organizationId: orgId, sessionId },
      });
      if (count >= MAX_MARKS_PER_SESSION) {
        throw new MarkError(
          409,
          'too_many',
          `a session holds at most ${MAX_MARKS_PER_SESSION} marks`,
        );
      }
      return db.recordingMark.create({
        data: {
          organizationId: orgId,
          sessionId,
          at,
          shape: mark.shape,
          geometry: mark.geometry,
          color: mark.color,
          text: mark.text,
          createdByType: actor.type,
          createdById: actor.id,
        },
      });
    });
    return markView(row);
  }

  /** Every mark showing at `at` ends there; repeating it changes nothing. */
  async clearMarks(orgId: string, sessionId: string, atValue: unknown): Promise<number> {
    const session = await this.session(orgId, sessionId);
    const at = this.within(session, when(atValue));
    const { count } = await this.db.recordingMark.updateMany({
      where: { organizationId: orgId, sessionId, at: { lte: at }, endAt: null },
      data: { endAt: at },
    });
    return count;
  }

  async addBookmark(
    orgId: string,
    actor: Actor,
    sessionId: string,
    input: { at?: unknown; label: unknown; note?: unknown },
    source: 'test' | 'user',
    /** The caller, for the manual-session rule (`ManualSessions.beforeStore`). */
    caller?: Principal,
  ): Promise<BookmarkView> {
    const session = await this.session(orgId, sessionId);
    const at = input.at === undefined ? new Date() : this.within(session, when(input.at));
    const label = oneLine(input.label, MAX_LABEL, 'label');
    if (!label) throw bad('a bookmark needs a label');
    const note = oneLine(input.note, MAX_NOTE, 'note');
    const row = await this.storing(caller, sessionId, 'bookmark', async (db) => {
      const count = await db.recordingBookmark.count({
        where: { organizationId: orgId, sessionId },
      });
      if (count >= MAX_BOOKMARKS_PER_SESSION) {
        throw new MarkError(
          409,
          'too_many',
          `a session holds at most ${MAX_BOOKMARKS_PER_SESSION} bookmarks`,
        );
      }
      return db.recordingBookmark.create({
        data: {
          organizationId: orgId,
          sessionId,
          at,
          label,
          note,
          source,
          createdByType: actor.type,
          createdById: actor.id,
        },
      });
    });
    return bookmarkView(row);
  }

  /**
   * Remove one mark or bookmark: its author may, and so may `othersToo` (an organisation admin).
   * A removed one is audited, since it was part of the evidence.
   */
  async remove(
    orgId: string,
    actor: Actor,
    sessionId: string,
    what: 'mark' | 'bookmark',
    id: string,
    othersToo: boolean,
  ): Promise<void> {
    const table = what === 'mark' ? this.db.recordingMark : this.db.recordingBookmark;
    const row = await table.findFirst({ where: { id, organizationId: orgId, sessionId } });
    if (!row) throw new MarkError(404, 'not_found', `unknown ${what}`);
    const own = row.createdByType === actor.type && row.createdById === actor.id;
    if (!own && !othersToo) {
      throw new MarkError(403, 'forbidden', `only its author or an admin may remove a ${what}`);
    }
    await table.delete({ where: { id } });
    await this.audit?.record({
      orgId,
      action: what === 'mark' ? 'session.mark_remove' : 'session.bookmark_remove',
      target: { type: 'session', id: sessionId },
      detail: { id, own },
    });
  }

  /** A session's recording parts, marks and bookmarks, all on the Hub's clock. */
  async read(orgId: string, sessionId: string): Promise<RecordingView> {
    const session = await this.session(orgId, sessionId);
    const [videos, marks, bookmarks] = await Promise.all([
      this.db.artifact.findMany({
        where: { organizationId: orgId, sessionId, kind: 'video', status: 'AVAILABLE' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.db.recordingMark.findMany({
        where: { organizationId: orgId, sessionId },
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
      }),
      this.db.recordingBookmark.findMany({
        where: { organizationId: orgId, sessionId },
        orderBy: [{ at: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const parts: RecordingPart[] = videos.map((v: any) => ({
      artifactId: v.id,
      name: v.name ?? null,
      startedAt: (v.mediaStartedAt ?? session.startTime).toISOString(),
      approximate: !v.mediaStartedAt,
      sizeBytes: Number(v.sizeBytes),
      sha256: v.sha256,
    }));
    // A part's name says its order; with a start time the clock does.
    parts.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    if (parts.some((p) => p.approximate))
      log.debug(`session ${sessionId}: recording start unknown`);
    return {
      sessionId,
      groupId: session.groupId,
      role: session.groupRole,
      status: session.status ?? null,
      startedAt: session.startTime?.toISOString() ?? null,
      endedAt: session.endTime?.toISOString() ?? null,
      device: {
        udid: session.deviceUdid ?? null,
        name: session.deviceName ?? null,
        platform: session.devicePlatform ?? null,
      },
      parts,
      marks: marks.map(markView),
      bookmarks: bookmarks.map(bookmarkView),
    };
  }
}
