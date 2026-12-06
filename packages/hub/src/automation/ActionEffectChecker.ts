/**
 * One session's `xenon:actionEffect` check: read the screen, let the action through, read again
 * until it differs or the settle time passes. It knows nothing of the session store, the timeline
 * or healing: it is handed a timed tunnel request and the action, and answers a verdict. Page
 * source and typed text are compared in memory and dropped; only hashes are kept between runs.
 */
import type { TunnelAnswer } from '../healing/SelfHealing';
import {
  nodeAt,
  parseSource,
  type Platform,
  type Rect,
  type SourceNode,
} from '../healing/locatorMatch';
import {
  EFFECT_BUDGET_MS,
  EFFECT_READ_TIMEOUT_MS,
  SETTLE_INTERVAL_MS,
  isBlindAt,
  pointsOf,
  sentTextOf,
  signatureOf,
  typedCheck,
  type CheckedAction,
  type EffectOutcome,
  type EffectReason,
  type EffectResult,
  type TypedCheck,
} from './actionEffect';

/**
 * A Hub request down the session's tunnel with its own timeout. `onSettled` fires once the device
 * has really answered, which after a timeout (answered 504 to us) may be much later.
 */
export type TimedRequest = (
  method: 'GET' | 'POST',
  path: string,
  body: string | undefined,
  timeoutMs: number,
  onSettled?: () => void,
) => Promise<TunnelAnswer>;

export interface Clock {
  now(): number;
  /** Resolves after `ms`, or early once `signal` aborts; never rejects. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: Clock = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    }),
};

const CHECKED_DRIVERS = new Set(['uiautomator2', 'xcuitest']);
const NATIVE = 'NATIVE_APP';

/** Why a check stopped early; thrown inside the check only, never out of `run`. */
class Stop extends Error {
  constructor(readonly reason: EffectReason) {
    super(reason);
  }
}

const reasonOf = (err: unknown): EffectReason => (err instanceof Stop ? err.reason : 'read_failed');

/** The first element's name: a webview DOM or a proxy's error page is never a native screen. */
const rootIsHtml = (xml: string) => /<(?![?!])([^\s>/]+)/.exec(xml)?.[1].toLowerCase() === 'html';

interface Before {
  sig: string;
  nodes: SourceNode[];
  rect: Rect | null;
}

interface RunClock {
  start: number;
  /** Time spent inside `act`: not the check's. */
  actMs: number;
  signal?: AbortSignal;
}

export class ActionEffectChecker {
  private readonly platform: Platform | null;
  private readonly supported: boolean;
  private readonly settleMs: number;
  private readonly clock: Clock;
  private context = NATIVE;
  /** Reads answered 504 by our timeout whose device answer has not arrived yet. */
  private waitingOn = 0;
  private tail: Promise<void> = Promise.resolve();
  /** The last run's after-signature when it said `no_effect`, until `noteRecorded` takes it. */
  private lastNoEffect: string | null = null;
  /** A recorded `no_effect` row the next before-read may prove was only late. */
  private late: { entryId: string; sig: string } | null = null;

  constructor(
    info: { platform: Platform | null; automationName: string | null; settleMs: number },
    private readonly request: TimedRequest,
    clock?: Clock,
  ) {
    this.platform = info.platform;
    this.supported =
      info.platform !== null && CHECKED_DRIVERS.has((info.automationName ?? '').toLowerCase());
    this.settleMs = info.settleMs;
    this.clock = clock ?? realClock;
  }

  /**
   * The session's own record of its context, from successful `POST /context` commands. Healing
   * keeps one too, but only when self-healing is on, so this cannot lean on it.
   */
  noteContext(rest: string, body: string | undefined, status: number): void {
    if (rest !== '/context' || status >= 400) return;
    try {
      const name = JSON.parse(body ?? '')?.name;
      if (typeof name === 'string') this.context = name;
    } catch {
      /* not JSON: Appium refused it, and the context did not change */
    }
  }

  /**
   * Runs `act` exactly once, with the check around it. Runs of one session are serialised, so two
   * commands never interleave their reads. Only `act`'s own exception leaves this method; any
   * failure of the check is an `unknown` verdict. `effect` is null when the command failed.
   */
  run<T extends { reply: { status: number } }>(
    action: CheckedAction,
    body: string | undefined,
    act: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ result: T; effect: EffectOutcome | null; correct: string | null }> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    // `previous` only ever resolves: a run whose act threw still releases in `finally`.
    return previous.then(() => this.check(action, body, act, signal)).finally(() => release());
  }

  /** The row `run` just answered for, so a later screen change can correct a `no_effect`. */
  noteRecorded(entryId: string | null, effect: EffectOutcome): void {
    const sig = this.lastNoEffect;
    this.lastNoEffect = null;
    if (entryId && sig && effect.result === 'no_effect') this.late = { entryId, sig };
  }

  private async check<T extends { reply: { status: number } }>(
    action: CheckedAction,
    body: string | undefined,
    act: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ result: T; effect: EffectOutcome | null; correct: string | null }> {
    const run: RunClock = { start: this.clock.now(), actMs: 0, signal };
    // A slot is good for the very next run only: whatever this run does is an action in between.
    const late = this.late;
    this.late = null;
    this.lastNoEffect = null;

    let before: Before | null = null;
    let skipped: EffectReason | null = null;
    try {
      before = await this.before(run, action);
    } catch (err) {
      skipped = reasonOf(err);
    }
    // The screen moved after the earlier settle time with no checked action since.
    const correct = late && before && before.sig !== late.sig ? late.entryId : null;

    const actStart = this.clock.now();
    let result: T;
    try {
      result = await act();
    } finally {
      run.actMs = this.clock.now() - actStart;
    }
    if (result.reply.status >= 400) return { result, effect: null, correct };

    let verdict: { result: EffectResult; reason: EffectReason | null };
    let typed: TypedCheck | null = null;
    if (!before) {
      verdict = { result: 'unknown', reason: skipped ?? 'read_failed' };
    } else {
      try {
        verdict = await this.after(run, action, body, before);
      } catch (err) {
        verdict = { result: 'unknown', reason: reasonOf(err) };
      }
      if (action.kind === 'type') {
        typed = await this.typed(run, action, body, before).catch(() => 'unreadable' as const);
      }
    }
    const ms = Math.max(0, Math.round(this.elapsed(run)));
    return { result, effect: { ...verdict, typed, ms }, correct };
  }

  /** The before-read, and the element's rectangle for element commands. */
  private async before(run: RunClock, action: CheckedAction): Promise<Before> {
    if (!this.supported) throw new Stop('unsupported');
    if (this.context !== NATIVE) throw new Stop('webview');
    const { sig, nodes } = await this.readScreen(run, true);
    let rect: Rect | null = null;
    if (action.elementId !== null) {
      const v = await this.read(run, `/element/${action.elementId}/rect`);
      const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
      const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((k) => r?.[k]);
      if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
        throw new Stop('read_failed');
      }
      rect = { x, y, width, height } as Rect;
    }
    return { sig, nodes: nodes!, rect };
  }

  /** Read until the screen differs or the settle time since the reply has passed. */
  private async after(
    run: RunClock,
    action: CheckedAction,
    body: string | undefined,
    before: Before,
  ): Promise<{ result: EffectResult; reason: EffectReason | null }> {
    const replyAt = this.clock.now();
    for (;;) {
      const { sig } = await this.readScreen(run, false);
      if (sig !== before.sig) return { result: 'changed', reason: null };
      const waited = this.clock.now() - replyAt;
      if (waited >= this.settleMs) break;
      const pause = Math.min(SETTLE_INTERVAL_MS, this.settleMs - waited);
      if (this.elapsed(run) + pause >= EFFECT_BUDGET_MS) throw new Stop('budget');
      await this.clock.sleep(pause, run.signal);
      // A client that hung up gets no reply anyway; stop loading the device.
      if (run.signal?.aborted) throw new Stop('read_failed');
    }
    this.lastNoEffect = before.sig;
    if (this.blind(action, body, before)) {
      this.lastNoEffect = null;
      return { result: 'unknown', reason: 'blind' };
    }
    return { result: 'no_effect', reason: null };
  }

  /** Whether the before-tree could not describe where the action landed. */
  private blind(action: CheckedAction, body: string | undefined, before: Before): boolean {
    if (action.kind === 'back') return false;
    if (action.kind === 'actions') {
      const { points, unresolved } = pointsOf(body);
      return unresolved || points.some((p) => isBlindAt(before.nodes, p));
    }
    const r = before.rect;
    if (!r) return true;
    return isBlindAt(before.nodes, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
  }

  /**
   * Whether the field holds what was typed. The node (from the before-tree, at the element's
   * exact rect) says whether it is a password field; with no node the answer is `unreadable`,
   * since a password field read as dots would otherwise be a false `mismatch`. An empty Android
   * field may answer its hint as its text (iOS its placeholder), so text equal to the node's hint
   * counts as empty: a hint could otherwise only cause a false `matched`. Neither string is kept.
   */
  private async typed(
    run: RunClock,
    action: CheckedAction,
    body: string | undefined,
    before: Before,
  ): Promise<TypedCheck> {
    const platform = this.platform!;
    const sent = sentTextOf(body);
    const node = before.rect ? nodeAt(before.nodes, before.rect) : null;
    if (sent === null || !node) return 'unreadable';
    // A secret field or special keys say nothing whatever the field holds: do not read it.
    if (typedCheck(sent, '', node, platform) === 'unreadable') return 'unreadable';
    const attr = platform === 'ios' ? 'value' : 'text';
    const v = await this.read(run, `/element/${action.elementId}/attribute/${attr}`);
    let field = typeof v === 'string' ? v : null;
    const hint = node.attrs[platform === 'ios' ? 'placeholderValue' : 'hint'];
    if (field !== null && hint && field === hint) field = '';
    return typedCheck(sent, field, node, platform);
  }

  /** A page-source read as a signature (and the tree, for the before-read). */
  private async readScreen(
    run: RunClock,
    withTree: boolean,
  ): Promise<{ sig: string; nodes: SourceNode[] | null }> {
    const xml = await this.read(run, '/source');
    if (typeof xml !== 'string' || rootIsHtml(xml)) throw new Stop('read_failed');
    const sig = signatureOf(xml, this.platform!);
    if (!sig) throw new Stop('read_failed');
    if (!withTree) return { sig, nodes: null };
    const nodes = parseSource(xml);
    if (!nodes) throw new Stop('read_failed');
    return { sig, nodes };
  }

  /**
   * One read, bounded by what is left of the budget. A read our timeout answered may still be
   * running on the device, and a command sent behind it would queue there, so no read is sent
   * until it settles.
   */
  private async read(run: RunClock, path: string): Promise<unknown> {
    if (this.waitingOn > 0) throw new Stop('timeout');
    if (run.signal?.aborted) throw new Stop('read_failed');
    const left = EFFECT_BUDGET_MS - this.elapsed(run);
    if (left <= 0) throw new Stop('budget');
    const timeoutMs = Math.min(EFFECT_READ_TIMEOUT_MS, left);
    let settled = false;
    let counted = false;
    const answer = await this.request('GET', path, undefined, timeoutMs, () => {
      settled = true;
      if (counted) {
        counted = false;
        this.waitingOn--;
      }
    });
    const { status, body } = answer.reply;
    if (status === 504) {
      // `forward` settles a device's own answer before returning: only our timeout leaves it open.
      if (!settled) {
        counted = true;
        this.waitingOn++;
      }
      throw new Stop(timeoutMs < EFFECT_READ_TIMEOUT_MS ? 'budget' : 'timeout');
    }
    if (status >= 400) throw new Stop('read_failed');
    try {
      return JSON.parse(body)?.value;
    } catch {
      throw new Stop('read_failed');
    }
  }

  /** The check's own time so far: wall time minus the action's. */
  private elapsed(run: RunClock): number {
    return this.clock.now() - run.start - run.actMs;
  }
}
