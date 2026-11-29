import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import { SlidingWindowLimiter } from '../auth/SlidingWindowLimiter';
import { mayInspectSession, type SessionCreator } from '../auth/sessionOwnership';
import type { AutomationService } from './AutomationService';

/** What an attached inspector reads; each kind has its own rate. */
export type InspectRead = 'source' | 'window' | 'find';

/** A refusal with the HTTP status the router answers and a stable code. */
export class InspectError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** For 429: when to try again. */
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = 'InspectError';
  }
}

/**
 * The strategies a find may use. The Hub's own `-custom:ai-*` locators are not among them: OCR
 * and AI finds keep virtual elements with the test's session and may send a screenshot to a
 * model, neither of which an attached viewer may do.
 */
export const INSPECT_STRATEGIES: readonly string[] = [
  'accessibility id',
  'id',
  'xpath',
  'class name',
  'name',
  '-android uiautomator',
  '-ios predicate string',
  '-ios class chain',
];

/** Who may, said to anyone else (ADR-0042, amended 2026-11-29). */
export const NOT_ALLOWED =
  "only the test's creator or an organisation admin with devices:control may inspect this test";

/** Reads per viewer, session and kind in any second (ADR-0042, amended 2026-11-29). */
export const INSPECT_RATES: Record<InspectRead, number> = { source: 1, window: 1, find: 4 };
/** One read waits at most this long; Appium still finishes it, but the viewer is answered. */
export const INSPECT_TIMEOUT_MS = 20_000;
const MAX_SELECTOR = 2048;
const MAX_AUDITED = 10_000;
const W3C_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The shape of the plugin's `verify-locator` with no action, so the dashboard reads it alike. */
export interface InspectFind {
  found: boolean;
  count: number;
  rect?: Rect;
  actionPerformed: 'none';
  error?: string;
  elapsedMs: number;
}

export interface SessionInspectorOptions {
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  automation: Pick<AutomationService, 'inspectTarget'>;
  audit?: AuditSink;
  now?: () => number;
  timeoutMs?: number;
}

function parse(body: string): any {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * The live inspector attached to a running test (ADR-0042, amended 2026-11-29): the page source,
 * the window and finds of the test's own Appium session, read through its tunnel and nothing
 * else. It never taps, types or clears, never touches the session's timeline or lease, and
 * never counts as the test's activity.
 *
 * Appium runs one session's commands one at a time, so every read makes the test's next command
 * wait. Three bounds keep that short: each viewer's reads are rate-limited per kind, one read at
 * a time runs per session whoever asks (a second is refused, not queued), and each waits at
 * most `INSPECT_TIMEOUT_MS`. All of it is in this Hub's memory, as the Appium session is.
 */
export class SessionInspector {
  private readonly limiters: Record<InspectRead, SlidingWindowLimiter>;
  /** Sessions with a read on their tunnel now. */
  private readonly inFlight = new Set<string>();
  /** Viewer and session pairs already audited as attached, oldest first. */
  private readonly attached = new Set<string>();
  private readonly timeoutMs: number;

  constructor(private readonly options: SessionInspectorOptions) {
    const now = options.now;
    this.limiters = {
      source: new SlidingWindowLimiter({ limit: INSPECT_RATES.source, windowMs: 1000, now }),
      window: new SlidingWindowLimiter({ limit: INSPECT_RATES.window, windowMs: 1000, now }),
      find: new SlidingWindowLimiter({ limit: INSPECT_RATES.find, windowMs: 1000, now }),
    };
    this.timeoutMs = options.timeoutMs ?? INSPECT_TIMEOUT_MS;
  }

  /** The page source of the screen the test is on, as Appium answers it. */
  async source(p: Principal, sessionId: string): Promise<{ source: string; platform: string }> {
    return this.read(p, sessionId, 'source', async (target) => {
      const { reply } = await target.request('GET', `/session/${target.appiumId}/source`);
      const value = this.valueOf(reply);
      return { source: String(value ?? ''), platform: (target.platform ?? '').toLowerCase() };
    });
  }

  /** The window in the driver's units, which the source's rects are in. */
  async window(p: Principal, sessionId: string): Promise<{ width: number; height: number }> {
    return this.read(p, sessionId, 'window', async (target) => {
      let { reply } = await target.request('GET', `/session/${target.appiumId}/window/rect`);
      if (reply.status !== 200) {
        ({ reply } = await target.request('GET', `/session/${target.appiumId}/window/size`));
      }
      const value = this.valueOf(reply);
      return { width: Number(value?.width), height: Number(value?.height) };
    });
  }

  /**
   * How many elements a locator matches now, and the rect when exactly one does. Only
   * `POST /elements` and `GET /element/:id/rect` reach Appium; anything else in the body (an
   * action, text) is ignored.
   */
  async find(p: Principal, sessionId: string, body: unknown): Promise<InspectFind> {
    const strategy = typeof (body as any)?.strategy === 'string' ? (body as any).strategy : '';
    const selector = typeof (body as any)?.selector === 'string' ? (body as any).selector : '';
    if (!INSPECT_STRATEGIES.includes(strategy)) {
      throw new InspectError(400, 'invalid_strategy', `strategy must be one of the locator kinds`);
    }
    if (!selector || selector.length > MAX_SELECTOR) {
      throw new InspectError(
        400,
        'invalid_selector',
        `selector must be 1 to ${MAX_SELECTOR} characters`,
      );
    }
    return this.read(p, sessionId, 'find', async (target) => {
      const started = Date.now();
      const elapsed = () => Date.now() - started;
      const { reply } = await target.request(
        'POST',
        `/session/${target.appiumId}/elements`,
        JSON.stringify({ using: strategy, value: selector }),
      );
      const parsed = parse(reply.body);
      if (reply.status !== 200) {
        return {
          found: false,
          count: 0,
          actionPerformed: 'none',
          error: String(parsed?.value?.message ?? `Appium answered ${reply.status}`),
          elapsedMs: elapsed(),
        };
      }
      const list: any[] = Array.isArray(parsed?.value) ? parsed.value : [];
      const count = list.length;
      if (count === 0)
        return { found: false, count: 0, actionPerformed: 'none', elapsedMs: elapsed() };
      const id = list[0]?.[W3C_ELEMENT] ?? list[0]?.ELEMENT;
      let rect: Rect | undefined;
      if (count === 1 && typeof id === 'string') {
        const answer = await target.request(
          'GET',
          `/session/${target.appiumId}/element/${encodeURIComponent(id)}/rect`,
        );
        const r = answer.reply.status === 200 ? parse(answer.reply.body)?.value : null;
        if (r && typeof r.x === 'number') {
          rect = { x: r.x, y: r.y, width: r.width, height: r.height };
        }
      }
      return {
        found: true,
        count,
        ...(rect ? { rect } : {}),
        actionPerformed: 'none',
        elapsedMs: elapsed(),
      };
    });
  }

  private valueOf(reply: { status: number; body: string }): any {
    const parsed = parse(reply.body);
    if (reply.status !== 200) {
      const status = reply.status === 504 ? 504 : 502;
      throw new InspectError(
        status,
        'appium_error',
        String(parsed?.value?.message ?? `Appium answered ${reply.status}`),
      );
    }
    return parsed?.value;
  }

  private async read<T>(
    p: Principal,
    sessionId: string,
    kind: InspectRead,
    run: (target: NonNullable<ReturnType<AutomationService['inspectTarget']>>) => Promise<T>,
  ): Promise<T> {
    const { sessions, automation, audit } = this.options;
    const creator = await sessions.creatorOf(sessionId, p.orgId);
    if (!creator) throw new InspectError(404, 'unknown_session', 'unknown session');
    const viewer = `${sessionId}\u0000${p.actor.type}:${p.actor.id}`;
    const event = {
      orgId: p.orgId,
      action: 'session.inspector_attach' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
    };
    if (!mayInspectSession(p, creator)) {
      await audit?.record({
        ...event,
        outcome: 'failure',
        reason: NOT_ALLOWED,
      });
      throw new InspectError(403, 'forbidden', NOT_ALLOWED);
    }
    const target = automation.inspectTarget(p.orgId, sessionId, this.timeoutMs);
    if (!target) {
      this.forget(sessionId);
      throw new InspectError(
        409,
        'session_not_running',
        'the session runs no Appium session on this Hub: it has ended, or is not a test',
      );
    }
    // Busy first: a read refused because another is running does not use up the viewer's rate.
    if (this.inFlight.has(sessionId)) {
      throw new InspectError(
        429,
        'inspector_busy',
        'another inspector read of this session is running',
        250,
      );
    }
    const limit = this.limiters[kind].take(viewer);
    if (!limit.allowed) {
      throw new InspectError(
        429,
        'rate_limited',
        `at most ${INSPECT_RATES[kind]} ${kind} reads a second`,
        limit.retryAfterMs,
      );
    }
    // Taken before anything awaits, so two reads arriving together cannot both pass the check.
    this.inFlight.add(sessionId);
    try {
      if (!this.attached.has(viewer)) {
        // Audited once per viewer and session, at the first read allowed; the reads themselves
        // are not, and the detail names no locator and no capability.
        if (this.attached.size >= MAX_AUDITED) {
          const oldest = this.attached.values().next();
          if (!oldest.done) this.attached.delete(oldest.value);
        }
        this.attached.add(viewer);
        await audit?.record({
          ...event,
          outcome: 'success',
          detail: {
            deviceId: target.device.id,
            udid: target.device.udid,
            creator: creator.createdById === p.actor.id && creator.createdByType === p.actor.type,
          },
        });
      }
      return await run(target);
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  /** Drops what is kept for a session that no longer runs. */
  private forget(sessionId: string): void {
    const prefix = `${sessionId}\u0000`;
    for (const key of this.attached) if (key.startsWith(prefix)) this.attached.delete(key);
  }
}
