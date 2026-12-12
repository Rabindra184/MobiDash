import { randomUUID } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import type { EffectOutcome, EffectReason, EffectResult, TypedCheck } from './actionEffect';

const log = createLogger('CommandTimeline');

/** Longest error message kept; Appium's can run to pages (a whole page source, say). */
const MAX_MESSAGE = 1_000;
/** Longest locator or step name kept. */
const MAX_DETAIL = 200;
/** A session that sends more than this keeps only its first commands, and says so. */
export const DEFAULT_MAX_PER_SESSION = 20_000;
const FLUSH_MS = 250;
const FLUSH_BATCH = 200;

/** Where a failure screenshot the Node took for a tunnel request is filed (docs/adr/0026). */
export const failureScreenshotRequestId = (tunnelId: string, requestId: number) =>
  `failure:${tunnelId}:${requestId}`;

/**
 * `note` is a line the test wrote for its own log (`xenon: debug`); `heal` is a find the Hub
 * answered with another element (docs/adr/0031), right after that find's own entry; `test` is a
 * test's start (named by its id) or end (named by its verdict) inside the session.
 */
export type TimelineKind = 'command' | 'step' | 'status' | 'note' | 'heal' | 'test';

export interface TimelineEntry {
  kind: TimelineKind;
  method?: string | null;
  path?: string | null;
  name: string;
  detail?: string | null;
  status?: number | null;
  error?: string | null;
  message?: string | null;
  startedAt: Date;
  durationMs: number;
  appiumSessionId?: string | null;
  tunnelId?: string | null;
  tunnelRequestId?: number | null;
  clientRequestId?: string | null;
  screenshotArtifactId?: string | null;
  /** `xenon:actionEffect`'s verdict on this command (docs/superpowers/specs, action effect). */
  effect?: EffectOutcome | null;
}

/** One session's place in the timeline: owned by whoever records it. */
export interface TimelineCursor {
  orgId: string;
  sessionId: string;
  nextSeq: number;
  truncated: boolean;
}

export interface TimelineView {
  id: string;
  seq: number;
  kind: TimelineKind;
  at: string;
  durationMs: number;
  method: string | null;
  path: string | null;
  name: string;
  detail: string | null;
  status: number | null;
  error: string | null;
  message: string | null;
  screenshotArtifactId: string | null;
  effect: {
    result: EffectResult;
    reason: EffectReason | null;
    typed: TypedCheck | null;
    ms: number;
  } | null;
  correlation: {
    appiumSessionId: string | null;
    tunnelId: string | null;
    tunnelRequestId: number | null;
    clientRequestId: string | null;
  };
}

const clip = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string' || value === '') return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** A client's own request id, when it is a plain token: `X-Request-Id`, `traceparent`. */
export function clientRequestIdOf(headers: Record<string, unknown>): string | null {
  for (const name of ['x-request-id', 'x-correlation-id', 'traceparent']) {
    const value = headers[name];
    if (typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value)) return value;
  }
  return null;
}

/** The W3C error code and message of a failed reply; null for a success. */
export function errorOf(
  status: number,
  body: string,
): { error: string | null; message: string | null } | null {
  if (status < 400) return null;
  try {
    const value = JSON.parse(body)?.value;
    return {
      error: clip(value?.error, 100),
      // The stacktrace is never kept: it is Appium's, long, and says nothing a tester can act on.
      message: clip(value?.message, MAX_MESSAGE),
    };
  } catch {
    return { error: null, message: null };
  }
}

const parse = (body: string | undefined): any => {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

/** Path below `/session/:id` with element and shadow ids replaced, to match a name against. */
export function templateOf(rest: string): string {
  return rest
    .replace(/\/(element|shadow)\/(?!active$)[^/]+/g, '/$1/:id')
    .replace(/\/(attribute|property|css)\/[^/]+$/, '/$1/:name');
}

const NAMES: Record<string, string> = {
  'GET ': 'get session',
  'DELETE ': 'end session',
  'POST /element': 'find element',
  'POST /elements': 'find elements',
  'POST /element/:id/element': 'find child element',
  'POST /element/:id/elements': 'find child elements',
  'POST /shadow/:id/element': 'find element in shadow root',
  'POST /shadow/:id/elements': 'find elements in shadow root',
  'GET /element/active': 'get active element',
  'POST /element/active': 'get active element',
  'POST /element/:id/click': 'click',
  'POST /element/:id/clear': 'clear',
  'POST /element/:id/value': 'send keys',
  'GET /element/:id/text': 'get text',
  'GET /element/:id/attribute/:name': 'get attribute',
  'GET /element/:id/property/:name': 'get property',
  'GET /element/:id/css/:name': 'get css value',
  'GET /element/:id/name': 'get tag name',
  'GET /element/:id/rect': 'get element rect',
  'GET /element/:id/enabled': 'is enabled',
  'GET /element/:id/selected': 'is selected',
  'GET /element/:id/displayed': 'is displayed',
  'GET /element/:id/screenshot': 'element screenshot',
  'GET /element/:id/shadow': 'get shadow root',
  'GET /source': 'page source',
  'GET /screenshot': 'screenshot',
  'POST /actions': 'perform actions',
  'DELETE /actions': 'release actions',
  'POST /execute/sync': 'execute script',
  'POST /execute/async': 'execute async script',
  'GET /timeouts': 'get timeouts',
  'POST /timeouts': 'set timeouts',
  'POST /url': 'navigate',
  'GET /url': 'get url',
  'POST /back': 'back',
  'POST /forward': 'forward',
  'POST /refresh': 'refresh',
  'GET /title': 'get title',
  'GET /window': 'get window handle',
  'GET /window/handles': 'get window handles',
  'GET /window/rect': 'get window rect',
  'POST /window/rect': 'set window rect',
  'GET /context': 'get context',
  'POST /context': 'set context',
  'GET /contexts': 'get contexts',
  'GET /orientation': 'get orientation',
  'POST /orientation': 'set orientation',
  'GET /alert/text': 'get alert text',
  'POST /alert/accept': 'accept alert',
  'POST /alert/dismiss': 'dismiss alert',
  'POST /keys': 'send keys',
  'POST /appium/element/:id/value': 'send keys',
  'GET /appium/device/current_activity': 'current activity',
  'POST /appium/device/activate_app': 'activate app',
  'POST /appium/device/terminate_app': 'terminate app',
};

/** Commands whose error message could repeat what was typed: only the error code is kept. */
const TYPING = new Set(['send keys']);

/**
 * What a forwarded command is, for a person reading the timeline: a name, and a detail that helps
 * (the locator of a find, the name of a `mobile:` script) but never what was typed or a URL.
 */
export function describeCommand(
  method: string,
  rest: string,
  body?: string,
): { name: string; detail: string | null; typing: boolean } {
  const template = templateOf(rest);
  let name = NAMES[`${method} ${template}`] ?? `${method} ${template || '/'}`;
  let detail: string | null = null;
  const parsed = method === 'POST' ? parse(body) : null;
  if (name.startsWith('find ') && parsed) {
    detail = clip(
      typeof parsed.using === 'string' && typeof parsed.value === 'string'
        ? `${parsed.using} ${parsed.value}`
        : null,
      MAX_DETAIL,
    );
  } else if (name === 'execute script' || name === 'execute async script') {
    // `mobile: swipe` and its kind name the command; any other script is the client's own code.
    const script = typeof parsed?.script === 'string' ? parsed.script.trim() : '';
    if (/^mobile:\s*[\w-]{1,64}$/.test(script)) name = `execute ${script.replace(/\s+/, ' ')}`;
  } else if (name === 'get attribute' || name === 'get property' || name === 'get css value') {
    detail = clip(decodeURIComponentSafe(rest.split('/').pop() ?? ''), MAX_DETAIL);
  } else if (name === 'set context' && typeof parsed?.name === 'string') {
    detail = clip(parsed.name, MAX_DETAIL);
  }
  return { name, detail, typing: TYPING.has(name) };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The command timeline of Appium sessions (XEN-123, docs/adr/0026). Writes are queued and
 * inserted in batches off the command path: a slow or failing database never delays a WebDriver
 * reply, and at worst loses timeline rows, never commands.
 */
export class CommandTimeline {
  private readonly queue: any[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private readonly maxPerSession: number;

  constructor(
    private readonly db: any,
    options: { maxPerSession?: number } = {},
  ) {
    this.maxPerSession = options.maxPerSession ?? DEFAULT_MAX_PER_SESSION;
  }

  cursor(orgId: string, sessionId: string): TimelineCursor {
    return { orgId, sessionId, nextSeq: 0, truncated: false };
  }

  /** Queue one entry; returns its id (the client's `X-Xenon-Command-Id`), or null once full. */
  record(cursor: TimelineCursor, entry: TimelineEntry): string | null {
    if (cursor.nextSeq >= this.maxPerSession) {
      if (!cursor.truncated) {
        cursor.truncated = true;
        log.warn(`Session ${cursor.sessionId}: timeline full at ${this.maxPerSession} entries`);
      }
      return null;
    }
    const id = randomUUID();
    this.queue.push({
      id,
      organizationId: cursor.orgId,
      sessionId: cursor.sessionId,
      seq: cursor.nextSeq++,
      kind: entry.kind,
      method: entry.method ?? null,
      path: entry.path ?? null,
      name: entry.name,
      detail: entry.detail ?? null,
      status: entry.status ?? null,
      error: entry.error ?? null,
      message: entry.message ?? null,
      startedAt: entry.startedAt,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      appiumSessionId: entry.appiumSessionId ?? null,
      tunnelId: entry.tunnelId ?? null,
      tunnelRequestId: entry.tunnelRequestId ?? null,
      clientRequestId: entry.clientRequestId ?? null,
      screenshotArtifactId: entry.screenshotArtifactId ?? null,
      effect: entry.effect?.result ?? null,
      effectReason: entry.effect?.reason ?? null,
      typedCheck: entry.effect?.typed ?? null,
      effectMs: entry.effect ? Math.max(0, Math.round(entry.effect.ms)) : null,
    });
    if (this.queue.length >= FLUSH_BATCH) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
      this.timer.unref?.();
    }
    return id;
  }

  /**
   * Files a screenshot taken after the entry was recorded (a step's, docs/adr/0026): on the entry
   * while it is still queued, else on its row. Never fails the session.
   */
  async attachScreenshot(
    cursor: TimelineCursor,
    entryId: string,
    artifactId: string,
  ): Promise<void> {
    const queued = this.queue.find((r) => r.id === entryId);
    if (queued) {
      queued.screenshotArtifactId = artifactId;
      return;
    }
    // A flush may be writing it now: wait for the write, then update the row.
    await this.flushing;
    try {
      await this.db.sessionCommand.updateMany({
        where: { id: entryId, organizationId: cursor.orgId, sessionId: cursor.sessionId },
        data: { screenshotArtifactId: artifactId },
      });
    } catch (err) {
      log.warn(`Could not file a step screenshot: ${(err as Error).message}`);
    }
  }

  /**
   * Rewrites a command's effect verdict after it was recorded (a read that finished late, or a
   * second look): result and reason only, so `typed` and `ms` stay. Never fails the session.
   */
  async attachEffect(
    cursor: TimelineCursor,
    entryId: string,
    effect: Pick<EffectOutcome, 'result' | 'reason'>,
  ): Promise<void> {
    const queued = this.queue.find((r) => r.id === entryId);
    if (queued) {
      queued.effect = effect.result;
      queued.effectReason = effect.reason;
      return;
    }
    await this.flushing;
    try {
      await this.db.sessionCommand.updateMany({
        where: { id: entryId, organizationId: cursor.orgId, sessionId: cursor.sessionId },
        data: { effect: effect.result, effectReason: effect.reason },
      });
    } catch (err) {
      log.warn(`Could not file a command's effect: ${(err as Error).message}`);
    }
  }

  /** Write everything queued so far; resolves once it is in the database (or dropped). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.flushing = this.flushing.then(async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, FLUSH_BATCH);
        try {
          await this.db.sessionCommand.createMany({ data: batch, skipDuplicates: true });
        } catch (err) {
          log.warn(`Dropped ${batch.length} timeline entries: ${(err as Error).message}`);
        }
      }
    });
    return this.flushing;
  }

  /**
   * A page of one session's timeline, oldest first, with failure screenshots joined from the
   * session's artifacts. Null when the organisation has no such session.
   */
  async list(
    orgId: string,
    sessionId: string,
    page: { after?: number; limit?: number } = {},
  ): Promise<{ sessionId: string; items: TimelineView[]; next: number | null } | null> {
    if (!(await this.known(orgId, sessionId))) return null;
    // A live session's newest entries may still be queued.
    await this.flush();
    const limit = Math.min(Math.max(page.limit ?? 500, 1), 1_000);
    const rows: any[] = await this.db.sessionCommand.findMany({
      where: {
        organizationId: orgId,
        sessionId,
        ...(page.after !== undefined ? { seq: { gt: page.after } } : {}),
      },
      orderBy: { seq: 'asc' },
      take: limit + 1,
    });
    const more = rows.length > limit;
    const items = rows.slice(0, limit);
    return {
      sessionId,
      items: await this.views(orgId, sessionId, items),
      next: more ? items[items.length - 1].seq : null,
    };
  }

  /**
   * What a report keeps of a timeline: its first failure (a failed command, or the test's failed
   * verdict) and its last `tail` entries, without reading the rest. `full` says the session
   * reached the cap, so what came after is not there. Null as `list`.
   */
  async outline(
    orgId: string,
    sessionId: string,
    tail: number,
  ): Promise<{ firstFailure: TimelineView | null; recent: TimelineView[]; full: boolean } | null> {
    if (!(await this.known(orgId, sessionId))) return null;
    await this.flush();
    const where = { organizationId: orgId, sessionId };
    const [failure, last] = await Promise.all([
      this.db.sessionCommand.findFirst({
        where: {
          ...where,
          OR: [
            { error: { not: null } },
            { status: { gte: 400 } },
            { kind: 'status', name: 'failed' },
          ],
        },
        orderBy: { seq: 'asc' },
      }),
      this.db.sessionCommand.findMany({ where, orderBy: { seq: 'desc' }, take: tail }),
    ]);
    const rows: any[] = last.reverse();
    const views = await this.views(orgId, sessionId, failure ? [failure, ...rows] : rows);
    return {
      firstFailure: failure ? views[0] : null,
      recent: failure ? views.slice(1) : views,
      full: rows.length > 0 && rows[rows.length - 1].seq >= this.maxPerSession - 1,
    };
  }

  private async known(orgId: string, sessionId: string): Promise<boolean> {
    return !!(await this.db.sessionRequest.findFirst({
      // An SDK lease's place in line (ADR-0030) is no session.
      where: { id: sessionId, organizationId: orgId, kind: 'session' },
      select: { id: true },
    }));
  }

  /** Rows as the API shows them, with the screenshots that are still stored. */
  private async views(orgId: string, sessionId: string, items: any[]): Promise<TimelineView[]> {
    const shots: any[] = items.some((r) => r.tunnelId)
      ? await this.db.artifact.findMany({
          where: {
            organizationId: orgId,
            sessionId,
            kind: 'screenshot',
            status: 'AVAILABLE',
            nodeRequestId: { startsWith: 'failure:' },
          },
          select: { id: true, nodeRequestId: true },
        })
      : [];
    const byRequest = new Map(shots.map((a) => [a.nodeRequestId, a.id]));
    // A screenshot the retention sweep has deleted (docs/adr/0051) is no link, not a broken one.
    const named = [...new Set(items.map((r) => r.screenshotArtifactId).filter(Boolean))];
    const stored = new Set<string>(
      named.length
        ? (
            await this.db.artifact.findMany({
              where: { organizationId: orgId, id: { in: named }, status: 'AVAILABLE' },
              select: { id: true },
            })
          ).map((a: { id: string }) => a.id)
        : [],
    );
    return items.map((r) => ({
      id: r.id,
      seq: r.seq,
      kind: r.kind,
      at: r.startedAt.toISOString(),
      durationMs: r.durationMs,
      method: r.method,
      path: r.path,
      name: r.name,
      detail: r.detail,
      status: r.status,
      error: r.error,
      message: r.message,
      screenshotArtifactId:
        (r.screenshotArtifactId && stored.has(r.screenshotArtifactId)
          ? r.screenshotArtifactId
          : null) ??
        (r.tunnelId && r.tunnelRequestId !== null
          ? (byRequest.get(failureScreenshotRequestId(r.tunnelId, r.tunnelRequestId)) ?? null)
          : null),
      effect: r.effect
        ? {
            result: r.effect,
            reason: r.effectReason ?? null,
            typed: r.typedCheck ?? null,
            ms: r.effectMs ?? 0,
          }
        : null,
      correlation: {
        appiumSessionId: r.appiumSessionId,
        tunnelId: r.tunnelId,
        tunnelRequestId: r.tunnelRequestId,
        clientRequestId: r.clientRequestId,
      },
    }));
  }
}
