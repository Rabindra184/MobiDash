/**
 * Self-healing on `/wd/hub` (docs/adr/0031). The Hub, not the Node, does it: a root `find element`
 * that answers "no such element" is retried as an XPath to the element of the page that best fits
 * what the same locator found before (its fingerprint). After a find succeeds, the element's
 * fingerprint is learnt in the background, once per locator.
 *
 * The Hub's own requests go down the session's tunnel with `evidence: false`, so the Node takes no
 * failure screenshot for them. Healing never runs without a fingerprint, outside the native
 * context, or for a locator that failed to heal on the same page moments ago: an explicit wait
 * that polls for an absent element costs at most one page source every few seconds.
 */
import { createHash } from 'crypto';
import { createLogger } from '@xenon/core';
import {
  candidateXpaths,
  fingerprintOf,
  nodeAt,
  parseSource,
  pickWinner,
  scoreNodes,
  type Platform,
  type SourceNode,
} from './locatorMatch';
import type { SelectorHealthService, SelectorKey } from './SelectorHealthService';

const log = createLogger('SelfHealing');

/** After a find fails to heal, the same locator is not tried again for this long. */
export const HEAL_COOLDOWN_MS = 3_000;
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
  /** `xenon:selfHealing` if the session sent it (or the plugin's `healingTiers`), else the Hub's default. */
  enabled: boolean;
  /** The WebDriver context; only `NATIVE_APP` heals. */
  context: string;
  /** The session's build, looked up once: clean finds count only inside one. */
  buildId?: Promise<string | null>;
  cooldown: Map<string, { until: number; sourceHash: string | null }>;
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
  healedSelector: string;
  confidence: number;
  durationMs: number;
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
 * translated to it), else undefined, and the Hub's default (`XENON_SELF_HEALING`) applies.
 */
export function selfHealingWanted(caps: Record<string, unknown>): boolean | undefined {
  const asked = caps['xenon:selfHealing'];
  if (asked === true || asked === 'true') return true;
  if (asked === false || asked === 'false') return false;
  return undefined;
}

/** A browser session, or one Appium starts in the app's webview. */
export function startsInWeb(caps: Record<string, unknown>): boolean {
  const browser = caps.browserName ?? caps['appium:browserName'];
  const auto = caps['appium:autoWebview'] ?? caps.autoWebview;
  return (typeof browser === 'string' && browser.trim() !== '') || auto === true || auto === 'true';
}

export class SelfHealing {
  private readonly learnt = new Set<string>();

  constructor(
    private readonly store: SelectorHealthService,
    private readonly db: any,
    /**
     * The Hub's default, `XENON_SELF_HEALING`: whether a session that does not say heals and
     * learns. A session's own `xenon:selfHealing` wins either way.
     */
    readonly enabled = true,
  ) {}

  session(
    input: Omit<HealingSession, 'cooldown' | 'fingerprints' | 'learning' | 'context'>,
    /** A browser session, or one that starts in its app's webview, is not native until it says so. */
    startsInWeb = false,
  ): HealingSession {
    return {
      ...input,
      enabled: input.enabled,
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
   * Try to heal a failed root find. Null when it does not apply or nothing fits clearly; never
   * throws, so a healing fault only ever leaves the original failure standing.
   */
  async heal(s: HealingSession, request: HubRequest, key: SelectorKey): Promise<Healed | null> {
    if (!this.applies(s, key)) return null;
    const started = Date.now();
    const cooldownKey = `${key.strategy}\u0000${key.selector}`;
    const cooling = s.cooldown.get(cooldownKey);
    if (cooling && cooling.until > started) return null;
    try {
      const fp = await this.fingerprintFor(s, key);
      if (!fp) return null;
      const source = valueOf(await request('GET', `/session/${s.appiumId}/source`));
      if (typeof source !== 'string') return null;
      const sourceHash = createHash('sha256').update(source).digest('hex');
      const fail = () => {
        s.cooldown.set(cooldownKey, { until: Date.now() + HEAL_COOLDOWN_MS, sourceHash });
        return null;
      };
      if (cooling && cooling.sourceHash === sourceHash) return fail();
      const nodes = parseSource(source);
      if (!nodes) return fail();
      const winner = pickWinner(scoreNodes(nodes, fp, s.platform));
      if (!winner) return fail();
      for (const xpath of candidateXpaths(winner.node, nodes, s.platform)) {
        if (xpath === key.selector) continue;
        const found = await request(
          'POST',
          `/session/${s.appiumId}/element`,
          JSON.stringify({ using: 'xpath', value: xpath }),
        );
        if (found.reply.status !== 200 || !elementIdOf(found.reply.body)) continue;
        s.cooldown.delete(cooldownKey);
        if (winner.score > RELEARN_CONFIDENCE) this.relearn(s, key, winner.node);
        return {
          reply: found.reply,
          requestId: found.requestId,
          healedSelector: xpath,
          confidence: Math.round(winner.score * 1000) / 1000,
          durationMs: Date.now() - started,
        };
      }
      return fail();
    } catch (err) {
      log.warn(`Session ${s.sessionId}: healing failed: ${(err as Error).message}`);
      return null;
    }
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
