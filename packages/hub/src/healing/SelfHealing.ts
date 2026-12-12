/**
 * Self-healing on `/wd/hub` (docs/adr/0031, 0047). The Hub, not the Node, does it: a root
 * `find element` that answers "no such element" is tried against the plugin's tiers in order, the
 * page source and the screenshot each fetched at most once:
 *
 * 2. Fuzzy XML: an XPath to the element of the page that best fits what the same locator found
 *    before (its fingerprint).
 * 3. OCR: the locator's words (learnt, or named in the locator) read off the screenshot locally.
 * 4. Visual AI: the organisation's provider locates the element on the screenshot.
 * 5. LLM: the provider is sent the redacted page source and answers an XPath, which must select
 *    exactly one element.
 *
 * Tiers 3 and 4 answer the real element under the place they found when one plainly is there,
 * else a virtual element (`omni_heal_…`) that the vision commands act on (ADR-0041). After a find
 * succeeds, the element's fingerprint is learnt in the background, once per locator.
 *
 * The Hub's own requests go down the session's tunnel with `evidence: false`, so the Node takes no
 * failure screenshot for them. Healing never runs outside the native context, without something
 * to look for, or for a locator that failed to heal moments ago: an explicit wait that polls for
 * an absent element costs at most one page source (and one screenshot) every few seconds. A heal
 * takes `HEAL_BUDGET_MS` at most.
 */
import { createHash } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import {
  candidateXpaths,
  fingerprintOf,
  nodeAt,
  parseSource,
  pickWinner,
  scoreNodes,
  type Fingerprint,
  type Platform,
  type SourceNode,
} from './locatorMatch';
import type { HealTier, SelectorHealthService, SelectorKey } from './SelectorHealthService';
import { askForXpath, hintsFor, typeInSelector, type LlmHealer } from './healingTiers';
import { DEFAULT_HEALING_TIERS, coerceHealingTiers, type TierNumber } from './tierList';
import { redactedSource, nodeForBox } from './locatorMatch';
import type { AuditSink } from '../audit/AuditService';
import type { AiResolver, ResolvedAi } from '../ai/AiSettingsService';
import type { AiTarget } from '../ai/providers';
import type { OcrReader } from '../vision/ocr';
import { findText, wordRuns, type OcrWordBox } from '../vision/ocrTextMatch';
import { redact } from '../failures/FailureDiagnosis';
import { ModelVisionAi, type VisionAi } from '../vision/visionAi';
import {
  FIND_CONFIDENCE,
  boxRect,
  iconRect,
  newVirtualId,
  screenScale,
  toDriverRect,
  type Rect,
  type VisionSession,
} from '../vision/VisionCommands';

const log = createLogger('SelfHealing');

/** After a find fails to heal, the same locator is not tried again for this long. */
export const HEAL_COOLDOWN_MS = 3_000;
/** All tiers of one heal together, provider calls and OCR included (constitution 13). */
export const HEAL_BUDGET_MS = 40_000;
/** A tier that would have less than this left is not started. */
const MIN_TIER_MS = 1_000;
const AI_CALL_MS = 30_000;
/** The plugin's confidence for a Visual AI and an LLM heal. */
const VISUAL_CONFIDENCE = 0.8;
const LLM_CONFIDENCE = 0.95;
/** OCR is skipped when this many reads already wait for the Hub's one OCR worker. */
const OCR_SKIP_WAITING = 2;
/** Cooldown entries kept per session, least recently used dropped first (constitution 13). */
export const MAX_COOLDOWNS = 500;
/** A hint this short ("No", "OK", "Sign in") must be a whole OCR run, not part of a sentence. */
const SHORT_HINT_WORDS = 2;
const SHORT_HINT_CHARS = 12;
const FINGERPRINT_CACHE_MS = 30_000;
const MAX_LEARNT_KEYS = 10_000;
/** A healed find this sure also replaces the locator's fingerprint, as in the plugin. */
const RELEARN_CONFIDENCE = 0.7;
/** Locators the Hub cannot reason about: images, and plugin-side AI finders. */
const NEVER_HEALED = /^-(image|custom)/;
const W3C_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

export interface TunnelAnswer {
  reply: { status: number; body: string };
  requestId: number | null;
}

/** A request down the session's tunnel, made by the Hub, never screenshotted on failure. */
export type HubRequest = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: string,
) => Promise<TunnelAnswer>;

/** One session's healing state, kept with the session. */
export interface HealingSession {
  orgId: string;
  sessionId: string;
  appiumId: string;
  platform: Platform;
  appId: string;
  deviceUdid: string;
  /**
   * `xenon:selfHealing` if the session sent it (or the plugin's `healingTiers`), else the
   * organisation's default (`healing_settings`), else the Hub's (`XENON_SELF_HEALING`).
   */
  enabled: boolean;
  /** `xenon:healingTiers`, else 1 to 4: the LLM runs only for a session that names tier 5. */
  tiers: ReadonlySet<TierNumber>;
  /** `xenon:aiVision: false`: neither AI tier sends anything of this session. */
  aiWithheld: boolean;
  /** Where tiers 3 and 4 keep the virtual elements they answer; none, they answer real ones only. */
  vision: VisionSession | null;
  /** The WebDriver context; only `NATIVE_APP` heals. */
  context: string;
  /** The session's build, looked up once: clean finds count only inside one. */
  buildId?: Promise<string | null>;
  /** A failed heal's page source and screenshot, so an unchanged one is not read again. */
  cooldown: Map<string, { until: number; sourceHash: string | null; screenHash?: string | null }>;
  fingerprints: Map<
    string,
    { at: number; fp: Awaited<ReturnType<SelectorHealthService['fingerprint']>> }
  >;
  /** Learning runs one at a time per session, off the reply path. */
  learning: Promise<void>;
}

export interface Healed {
  reply: { status: number; body: string };
  requestId: number | null;
  tier: HealTier;
  /** `xpath`, or `xenon:visual` for a virtual element. */
  healedStrategy: string;
  healedSelector: string;
  confidence: number;
  durationMs: number;
}

type Found = Omit<Healed, 'durationMs'>;

/** What the tiers after Fuzzy XML need; without one, that tier does not run. */
export interface HealingTierDeps {
  /** OCR (tier 3): the vision commands' reader. */
  ocr?: OcrReader | null;
  /** The organisation's AI provider (tiers 4 and 5, docs/adr/0043). */
  resolver?: AiResolver | null;
  /** Every AI call is recorded here before anything is sent (`session.ai_vision`). */
  audit?: AuditSink | null;
  /** Seams for tests: the provider's vision and the LLM's question. */
  visionAi?: (target: AiTarget) => VisionAi;
  llm?: LlmHealer;
  budgetMs?: number;
}

export function locatorOf(body: string | undefined): SelectorKey | null {
  try {
    const parsed = JSON.parse(body ?? '');
    return typeof parsed?.using === 'string' && typeof parsed?.value === 'string' && parsed.value
      ? { appId: '', strategy: parsed.using, selector: parsed.value }
      : null;
  } catch {
    return null;
  }
}

const elementIdOf = (body: string): string | null => {
  try {
    const value = JSON.parse(body)?.value;
    const id = value?.[W3C_ELEMENT] ?? value?.ELEMENT;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
};

const elementReply = (id: string) => ({
  status: 200,
  body: JSON.stringify({ value: { ELEMENT: id, [W3C_ELEMENT]: id } }),
});

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Whether OCR read the words asked for, ignoring case, spacing and punctuation at the ends. */
export function sameWords(read: string, wanted: string): boolean {
  const norm = (t: string) =>
    t
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return norm(read) === norm(wanted) && norm(wanted) !== '';
}

type Cooldown = HealingSession['cooldown'] extends Map<string, infer V> ? V : never;

/** Sets a cooldown, keeping the session's map to `MAX_COOLDOWNS` (least recently set dropped). */
export function coolDown(s: HealingSession, key: string, entry: Cooldown): void {
  s.cooldown.delete(key);
  s.cooldown.set(key, entry);
  while (s.cooldown.size > MAX_COOLDOWNS) {
    s.cooldown.delete(s.cooldown.keys().next().value as string);
  }
}

/** Whether a hint is one or two short words, which OCR must find as a whole run. */
function shortHint(text: string): boolean {
  const t = text.trim();
  return t.split(/\s+/).length <= SHORT_HINT_WORDS && t.length <= SHORT_HINT_CHARS;
}

/** OCR runs as matches: their box, words and lowest confidence. */
function runsOf(words: OcrWordBox[]): OcrWordBox[] {
  return wordRuns(words).map((run) => ({
    x0: Math.min(...run.map((w) => w.x0)),
    y0: Math.min(...run.map((w) => w.y0)),
    x1: Math.max(...run.map((w) => w.x1)),
    y1: Math.max(...run.map((w) => w.y1)),
    text: run.map((w) => w.text).join(' '),
    confidence: Math.min(...run.map((w) => w.confidence)),
  }));
}

/** Rejects once `ms` have passed; the work behind it is left to finish on its own. */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took too long`)), Math.max(0, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

const valueOf = (answer: TunnelAnswer): any => {
  if (answer.reply.status >= 400) return undefined;
  try {
    return JSON.parse(answer.reply.body)?.value;
  } catch {
    return undefined;
  }
};

/** Whether a reply is W3C "no such element". */
export function isNoSuchElement(status: number, body: string): boolean {
  if (status !== 404) return false;
  try {
    return JSON.parse(body)?.value?.error === 'no such element';
  } catch {
    return false;
  }
}

/** The app a session drives: Appium's answer first, then what was asked for; '' when neither says. */
export function appIdOf(
  ...capabilitySets: Array<Record<string, unknown> | null | undefined>
): string {
  for (const caps of capabilitySets) {
    if (!caps) continue;
    for (const name of ['appPackage', 'bundleId']) {
      const value = caps[name] ?? caps[`appium:${name}`];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
    }
  }
  return '';
}

/**
 * What the session asked for: `xenon:selfHealing` true or false (the plugin's `healingTiers` is
 * translated to it), else whether its `xenon:healingTiers` names any tier, else undefined, and
 * the Hub's default (`XENON_SELF_HEALING`) applies.
 */
export function selfHealingWanted(caps: Record<string, unknown>): boolean | undefined {
  const asked = caps['xenon:selfHealing'];
  if (asked === true || asked === 'true') return true;
  if (asked === false || asked === 'false') return false;
  const tiers = coerceHealingTiers(caps['xenon:healingTiers']);
  if (tiers) return tiers.length > 0;
  return undefined;
}

/** The tiers a session runs: its `xenon:healingTiers`, else the default (1 to 4). */
export function sessionTiers(caps: Record<string, unknown>): ReadonlySet<TierNumber> {
  return new Set(coerceHealingTiers(caps['xenon:healingTiers']) ?? DEFAULT_HEALING_TIERS);
}

/** A browser session, or one Appium starts in the app's webview. */
export function startsInWeb(caps: Record<string, unknown>): boolean {
  const browser = caps.browserName ?? caps['appium:browserName'];
  const auto = caps['appium:autoWebview'] ?? caps.autoWebview;
  return (typeof browser === 'string' && browser.trim() !== '') || auto === true || auto === 'true';
}

export class SelfHealing {
  private readonly learnt = new Set<string>();
  private readonly tierDeps: HealingTierDeps;

  constructor(
    private readonly store: SelectorHealthService,
    private readonly db: any,
    /**
     * The Hub's default, `XENON_SELF_HEALING`: whether a session that does not say heals and
     * learns. A session's own `xenon:selfHealing` wins either way.
     */
    readonly enabled = true,
    tierDeps: HealingTierDeps = {},
  ) {
    this.tierDeps = tierDeps;
  }

  session(
    input: Omit<
      HealingSession,
      'cooldown' | 'fingerprints' | 'learning' | 'context' | 'tiers' | 'aiWithheld' | 'vision'
    > &
      Partial<Pick<HealingSession, 'tiers' | 'aiWithheld' | 'vision'>>,
    /** A browser session, or one that starts in its app's webview, is not native until it says so. */
    startsInWeb = false,
  ): HealingSession {
    return {
      ...input,
      enabled: input.enabled,
      tiers: input.tiers ?? new Set(DEFAULT_HEALING_TIERS),
      aiWithheld: input.aiWithheld ?? false,
      vision: input.vision ?? null,
      context: startsInWeb ? 'WEBVIEW' : 'NATIVE_APP',
      cooldown: new Map(),
      fingerprints: new Map(),
      learning: Promise.resolve(),
    };
  }

  /** Keep track of the context: a webview's DOM is not a native page source. */
  noteContext(s: HealingSession, rest: string, body: string | undefined, status: number): void {
    if (rest !== '/context' || status >= 400) return;
    try {
      const name = JSON.parse(body ?? '')?.name;
      if (typeof name === 'string') s.context = name;
    } catch {
      /* not JSON: Appium refused it, and the context did not change */
    }
  }

  private applies(s: HealingSession, key: SelectorKey): boolean {
    return s.enabled && s.context === 'NATIVE_APP' && !NEVER_HEALED.test(key.strategy);
  }

  private async fingerprintFor(s: HealingSession, key: SelectorKey) {
    const k = `${key.strategy}\u0000${key.selector}`;
    const cached = s.fingerprints.get(k);
    if (cached && Date.now() - cached.at < FINGERPRINT_CACHE_MS) return cached.fp;
    const fp = await this.store.fingerprint(s.orgId, s.platform, { ...key, appId: s.appId });
    s.fingerprints.set(k, { at: Date.now(), fp });
    return fp;
  }

  /**
   * Try to heal a failed root find, tier by tier. Null when it does not apply or nothing fits
   * clearly; never throws, so a healing fault only ever leaves the original failure standing.
   */
  async heal(
    s: HealingSession,
    request: HubRequest,
    key: SelectorKey,
    signal?: AbortSignal,
    /**
     * Told once when a tier ran (not for a find no tier reached: nothing learnt, a cooldown,
     * nothing allowed, an unchanged page), or when the heal broke: what was found, how long it
     * took, and whether it failed by an error, its time running out or the client leaving.
     */
    onTried?: (healed: Healed | null, ms: number, failed: boolean) => void,
  ): Promise<Healed | null> {
    if (!this.applies(s, key)) return null;
    const started = Date.now();
    const deadline = started + (this.tierDeps.budgetMs ?? HEAL_BUDGET_MS);
    const cooldownKey = `${key.strategy}\u0000${key.selector}`;
    const cooling = s.cooldown.get(cooldownKey);
    if (cooling && cooling.until > started) return null;
    let tried = false;
    let errored = false;
    let found: Healed | null = null;
    /** A tier that runs: its fault is logged and counted, and the next tier still runs. */
    const tier = async (name: HealTier, run: () => Promise<Found | null>) => {
      tried = true;
      try {
        return await run();
      } catch (err) {
        errored = true;
        log.info(`Session ${s.sessionId}: ${name} healed nothing: ${(err as Error).message}`);
        return null;
      }
    };
    try {
      const fp = await this.fingerprintFor(s, key);
      const hints = hintsFor(fp, key.strategy, key.selector, s.platform);
      const { ocr, resolver } = this.tierDeps;
      // Worked out before anything is fetched: a locator with nothing to go on costs nothing.
      const fuzzy = !!fp && (s.tiers.has(1) || s.tiers.has(2));
      // A deep OCR queue (busy text taps, other heals) is not waited on: OCR is skipped.
      const byOcr =
        s.tiers.has(3) && !!ocr && !!hints.text && (ocr.waiting ?? 0) < OCR_SKIP_WAITING;
      const aiAllowed = !!resolver && !s.aiWithheld;
      const visualWanted = aiAllowed && s.tiers.has(4) && !!hints.description;
      const llmWanted = aiAllowed && s.tiers.has(5);
      let ai: ResolvedAi | null = null;
      if (visualWanted || llmWanted) {
        const found = await resolver!.resolve(s.orgId);
        ai = 'ai' in found ? found.ai : null;
      }
      const visual = visualWanted && !!ai?.sendScreenshots;
      const llm = llmWanted && !!ai?.sendPageSource;
      if (!fuzzy && !byOcr && !visual && !llm) {
        // The organisation was asked and allows nothing: not again on every poll of a wait.
        if (visualWanted || llmWanted) {
          coolDown(s, cooldownKey, { until: Date.now() + HEAL_COOLDOWN_MS, sourceHash: null });
        }
        return null;
      }

      // Every request of the heal, the Hub's own, is held to its budget: the tunnel's own limit
      // is minutes. An abandoned request still runs on the device, but nobody waits for it.
      const timed: HubRequest = (method, path, body) => {
        const ms = deadline - Date.now();
        if (ms <= 0 || signal?.aborted) {
          return Promise.reject(new Error('the heal ran out of time'));
        }
        return within(
          request(method, path, body),
          ms,
          `${method} ${path.replace(/^\/session\/[^/]+/, '')}`,
        );
      };
      const source = await timed('GET', `/session/${s.appiumId}/source`).then(valueOf, () => null);
      const sourceHash =
        typeof source === 'string' ? createHash('sha256').update(source).digest('hex') : null;
      let screenHash: string | null = null;
      const fail = () => {
        coolDown(s, cooldownKey, {
          until: Date.now() + HEAL_COOLDOWN_MS,
          sourceHash,
          screenHash,
        });
        return null;
      };
      // An unchanged page is not read again by the tiers that only read the page; the screen
      // (a canvas, a game) can change under the same page source, so OCR and Visual AI look at
      // a new screenshot, but not at one that has not changed either.
      const samePage = !!cooling && sourceHash !== null && cooling.sourceHash === sourceHash;
      const nodes = typeof source === 'string' ? parseSource(source) : null;
      const left = () => deadline - Date.now();
      const go = () => !signal?.aborted && left() >= MIN_TIER_MS;
      /** Whether one more request of a tier's loop may start. */
      const more = () => !signal?.aborted && left() > 0;
      const done = (h: Found): Healed => {
        s.cooldown.delete(cooldownKey);
        found = { ...h, durationMs: Date.now() - started };
        return found;
      };

      if (fuzzy && !samePage && nodes && go()) {
        const healed = await tier('Fuzzy XML', () => this.fuzzy(s, timed, key, fp!, nodes, more));
        if (healed) return done(healed);
      }

      // One screenshot for every tier that needs it, taken only when one runs.
      let shot: Promise<Buffer | null> | null = null;
      const screenshot = () =>
        (shot ??= this.screenshot(s, timed).then((png) => {
          screenHash = png ? createHash('sha256').update(png).digest('hex') : null;
          return png;
        }));
      // For OCR and Visual AI: nothing when the screen is the one that healed nothing last time.
      const newScreen = async () => {
        const png = await screenshot();
        return png && !(cooling?.screenHash && cooling.screenHash === screenHash) ? png : null;
      };

      if (byOcr && go()) {
        const healed = await tier('OCR', () =>
          this.byOcr(s, timed, hints.text!, nodes, newScreen, left, more),
        );
        if (healed) return done(healed);
      }
      if (visual && go()) {
        const healed = await tier('Visual AI', () =>
          this.byVisualAi(s, timed, ai!, hints.description!, nodes, newScreen, left, more),
        );
        if (healed) return done(healed);
      }
      if (llm && !samePage && typeof source === 'string' && go()) {
        const healed = await tier('LLM', () =>
          this.byLlm(s, timed, key, fp, ai!, source, screenshot, left),
        );
        if (healed) return done(healed);
      }
      return fail();
    } catch (err) {
      errored = true;
      log.warn(`Session ${s.sessionId}: healing failed: ${(err as Error).message}`);
      return null;
    } finally {
      const outOfTime = !found && (signal?.aborted === true || Date.now() >= deadline);
      if (tried || errored)
        onTried?.(found, Date.now() - started, !found && (errored || outOfTime));
    }
  }

  /** Tier 2: the element that best fits the fingerprint, by an XPath Appium finds. */
  private async fuzzy(
    s: HealingSession,
    request: HubRequest,
    key: SelectorKey,
    fp: NonNullable<Awaited<ReturnType<SelectorHealthService['fingerprint']>>>,
    nodes: SourceNode[],
    more: () => boolean,
  ): Promise<Found | null> {
    const winner = pickWinner(scoreNodes(nodes, fp, s.platform));
    if (!winner) return null;
    for (const xpath of candidateXpaths(winner.node, nodes, s.platform)) {
      if (!more()) return null;
      if (xpath === key.selector) continue;
      const found = await request(
        'POST',
        `/session/${s.appiumId}/element`,
        JSON.stringify({ using: 'xpath', value: xpath }),
      );
      if (found.reply.status !== 200 || !elementIdOf(found.reply.body)) continue;
      if (winner.score > RELEARN_CONFIDENCE) this.relearn(s, key, winner.node);
      return {
        reply: found.reply,
        requestId: found.requestId,
        tier: 'Fuzzy XML',
        healedStrategy: 'xpath',
        healedSelector: xpath,
        confidence: round3(winner.score),
      };
    }
    return null;
  }

  /** Tier 3: the locator's words on the screenshot, read on the Hub. */
  private async byOcr(
    s: HealingSession,
    request: HubRequest,
    text: string,
    nodes: SourceNode[] | null,
    screenshot: () => Promise<Buffer | null>,
    left: () => number,
    more: () => boolean,
  ): Promise<Found | null> {
    const png = await screenshot();
    if (!png) return null;
    // A read this heal gives up on is dropped from the queue, never run for nobody.
    const giveUp = new AbortController();
    let words: OcrWordBox[];
    try {
      ({ words } = await within(
        this.tierDeps.ocr!.read(png, { signal: giveUp.signal }),
        left(),
        'OCR',
      ));
    } finally {
      giveUp.abort();
    }
    // The first in reading order, as a `-custom:ai-text` find answers, but only the words
    // themselves: "OK" is not healed to "Booking", nor "No" to "Notifications". A short hint
    // must be a whole run: "No" is not the start of "No results found".
    const [match] = (shortHint(text) ? runsOf(words) : findText(words, text)).filter(
      (m) => m.confidence > FIND_CONFIDENCE && sameWords(m.text, text),
    );
    if (!match) return null;
    const scale = await screenScale(s.platform, s.appiumId, request, png);
    return this.realOrVirtual(s, request, nodes, toDriverRect(boxRect(match), scale), more, {
      tier: 'OCR',
      prefix: 'omni_heal_ocr_',
      text: match.text,
      selector: `ocr:text=${JSON.stringify(match.text)}`,
      confidence: round3(match.confidence / 100),
    });
  }

  /** Tier 4: the organisation's provider locates the element on the screenshot. */
  private async byVisualAi(
    s: HealingSession,
    request: HubRequest,
    ai: ResolvedAi,
    description: string,
    nodes: SourceNode[] | null,
    screenshot: () => Promise<Buffer | null>,
    left: () => number,
    more: () => boolean,
  ): Promise<Found | null> {
    const png = await screenshot();
    if (!png) return null;
    const vision = this.tierDeps.visionAi?.(ai.target) ?? new ModelVisionAi(ai.target);
    await this.auditAi(s, 'heal', ai, { screenshot: true, pageSource: false });
    const point = await vision.locate(png, redact(description), Math.min(AI_CALL_MS, left()));
    if (!point) return null;
    const scale = await screenScale(s.platform, s.appiumId, request, png);
    return this.realOrVirtual(s, request, nodes, toDriverRect(iconRect(point), scale), more, {
      tier: 'Visual AI',
      prefix: 'omni_heal_ai_',
      selector: `visual:description=${JSON.stringify(description)}`,
      confidence: VISUAL_CONFIDENCE,
    });
  }

  /**
   * Tier 5: the provider reads the redacted page source (and the screenshot, when the session
   * also runs Visual AI and the organisation sends screenshots) and answers an XPath. It is used
   * only if it selects exactly one element, of the type the locator learnt or names: text in the
   * app that talks the model into another element (a "Delete" for a "Sign in" button) is not
   * followed. A locator whose type nobody knows is not sent at all.
   */
  private async byLlm(
    s: HealingSession,
    request: HubRequest,
    key: SelectorKey,
    fp: Fingerprint | null,
    ai: ResolvedAi,
    source: string,
    screenshot: () => Promise<Buffer | null>,
    left: () => number,
  ): Promise<Found | null> {
    const wantedType = fp?.nodeName || typeInSelector(key.strategy, key.selector);
    if (!wantedType) return null;
    const rebuilt = redactedSource(source, s.platform);
    if (!rebuilt) return null;
    // Labels can still hold an address, a card or a token: masked as failure diagnosis masks.
    const redacted = redact(rebuilt);
    const png = ai.sendScreenshots && s.tiers.has(4) ? await screenshot() : null;
    const ms = Math.min(AI_CALL_MS, left());
    if (ms < MIN_TIER_MS) return null;
    await this.auditAi(s, 'heal_llm', ai, { screenshot: !!png, pageSource: true });
    const answer = await (this.tierDeps.llm ?? askForXpath)(ai.target, {
      strategy: key.strategy,
      selector: redact(key.selector),
      platform: s.platform,
      source: redacted,
      ...(png ? { png } : {}),
      timeoutMs: Math.max(1, ms),
    });
    if (!answer || answer.xpath === key.selector) return null;
    const found = await request(
      'POST',
      `/session/${s.appiumId}/elements`,
      JSON.stringify({ using: 'xpath', value: answer.xpath }),
    );
    const list = valueOf(found);
    if (!Array.isArray(list) || list.length !== 1) return null;
    const id = list[0]?.[W3C_ELEMENT] ?? list[0]?.ELEMENT;
    if (typeof id !== 'string' || !id) return null;
    const type = valueOf(
      await request(
        'GET',
        `/session/${s.appiumId}/element/${encodeURIComponent(id)}/attribute/${
          s.platform === 'android' ? 'class' : 'type'
        }`,
      ),
    );
    if (type !== wantedType) {
      log.info(
        `Session ${s.sessionId}: the LLM's element is a ${String(type)}, not a ${wantedType}; refused`,
      );
      return null;
    }
    return {
      reply: elementReply(id),
      requestId: found.requestId,
      tier: 'LLM',
      healedStrategy: 'xpath',
      healedSelector: answer.xpath,
      confidence: LLM_CONFIDENCE,
    };
  }

  /**
   * The real element under a place on the screen when one plainly is (by an attribute XPath
   * Appium finds), else a virtual element there. Nothing is learnt from either.
   */
  private async realOrVirtual(
    s: HealingSession,
    request: HubRequest,
    nodes: SourceNode[] | null,
    rect: Rect,
    more: () => boolean,
    found: { tier: HealTier; prefix: string; text?: string; selector: string; confidence: number },
  ): Promise<Found | null> {
    const node = nodes ? nodeForBox(nodes, rect, s.platform) : null;
    if (node) {
      // Attribute XPaths only: an absolute path is not checked on iOS (ADR-0031).
      const xpaths = candidateXpaths(node, nodes!, s.platform).filter((x) => x.startsWith('//'));
      for (const xpath of xpaths) {
        if (!more()) break;
        const answer = await request(
          'POST',
          `/session/${s.appiumId}/element`,
          JSON.stringify({ using: 'xpath', value: xpath }),
        );
        if (answer.reply.status !== 200 || !elementIdOf(answer.reply.body)) continue;
        return {
          reply: answer.reply,
          requestId: answer.requestId,
          tier: found.tier,
          healedStrategy: 'xpath',
          healedSelector: xpath,
          confidence: found.confidence,
        };
      }
    }
    if (!s.vision) return null;
    const id = newVirtualId(found.prefix);
    s.vision.remember({
      id,
      ...(found.text !== undefined ? { text: found.text } : {}),
      rect,
      confidence: found.confidence,
    });
    return {
      reply: elementReply(id),
      requestId: null,
      tier: found.tier,
      healedStrategy: 'xenon:visual',
      healedSelector: found.selector,
      confidence: found.confidence,
    };
  }

  private async screenshot(s: HealingSession, request: HubRequest): Promise<Buffer | null> {
    try {
      const value = valueOf(await request('GET', `/session/${s.appiumId}/screenshot`));
      return typeof value === 'string' && value ? Buffer.from(value, 'base64') : null;
    } catch {
      return null;
    }
  }

  /** Recorded before anything is sent; never the image, the page or the answer. */
  private async auditAi(
    s: HealingSession,
    kind: 'heal' | 'heal_llm',
    ai: ResolvedAi,
    sent: { screenshot: boolean; pageSource: boolean },
  ): Promise<void> {
    await this.tierDeps.audit?.record({
      orgId: s.orgId,
      action: 'session.ai_vision',
      target: { type: 'session', id: s.sessionId },
      detail: { kind, provider: ai.target.provider, model: ai.target.model, ...sent },
    });
  }

  private relearn(s: HealingSession, key: SelectorKey, node: SourceNode): void {
    const fp = fingerprintOf(node, s.platform);
    if (!fp) return;
    s.fingerprints.delete(`${key.strategy}\u0000${key.selector}`);
    void this.store
      .saveFingerprint(s.orgId, s.platform, { ...key, appId: s.appId }, fp)
      .catch((e) => log.warn(`fingerprint not saved: ${(e as Error).message}`));
  }

  /** After a successful root find: learn the element, and count the find for verification. */
  afterFind(s: HealingSession, request: HubRequest, key: SelectorKey, body: string): void {
    if (!this.applies(s, key)) return;
    const elementId = elementIdOf(body);
    if (!elementId) return;
    const full = { ...key, appId: s.appId };
    void this.countCleanFind(s, full).catch((e) =>
      log.warn(`clean find not counted: ${(e as Error).message}`),
    );
    const learntKey = `${s.orgId}\u0000${s.appId}\u0000${s.platform}\u0000${key.strategy}\u0000${key.selector}`;
    if (this.learnt.has(learntKey)) return;
    // Tried once per process, whatever comes of it: an element that cannot be pinned down (a
    // container sharing its parent's rect) would otherwise cost a page source on every find.
    this.remember(learntKey);
    s.learning = s.learning.then(() =>
      this.learn(s, request, full, elementId).catch((e) =>
        log.debug(`Session ${s.sessionId}: nothing learnt: ${(e as Error).message}`),
      ),
    );
  }

  private async countCleanFind(s: HealingSession, key: SelectorKey): Promise<void> {
    s.buildId ??= this.db.session
      .findFirst({ where: { id: s.sessionId, organizationId: s.orgId }, select: { buildId: true } })
      .then((r: any) => r?.buildId ?? null)
      .catch(() => null);
    const buildId = await s.buildId;
    if (buildId) await this.store.recordCleanFind(s.orgId, key, buildId);
  }

  private remember(key: string): void {
    if (this.learnt.size >= MAX_LEARNT_KEYS) this.learnt.clear();
    this.learnt.add(key);
  }

  /**
   * The element's rect, then the page source; the element is the one node of the page with that
   * rect (and type). Nothing is stored when the element has gone or cannot be told apart.
   */
  private async learn(
    s: HealingSession,
    request: HubRequest,
    key: SelectorKey,
    elementId: string,
  ): Promise<void> {
    if (await this.store.fingerprint(s.orgId, s.platform, key)) return;
    const base = `/session/${s.appiumId}/element/${encodeURIComponent(elementId)}`;
    const rect = valueOf(await request('GET', `${base}/rect`));
    if (!rect || typeof rect.x !== 'number') return;
    const typeAnswer = await request(
      'GET',
      s.platform === 'android' ? `${base}/attribute/class` : `${base}/attribute/type`,
    );
    const type = valueOf(typeAnswer);
    const source = valueOf(await request('GET', `/session/${s.appiumId}/source`));
    if (typeof source !== 'string') return;
    const nodes = parseSource(source);
    const node = nodes && nodeAt(nodes, rect, typeof type === 'string' ? type : null);
    if (!node) return;
    // Nothing identifies a bare container: there is nothing to heal to, ever.
    const fp = fingerprintOf(node, s.platform);
    if (fp) await this.store.saveFingerprint(s.orgId, s.platform, key, fp);
  }
}
