/**
 * The Xenon plugin's OCR and AI vision commands, answered by the Hub on `/wd/hub`
 * (docs/adr/0041): `xe:smartTap`, `omniClick`, `visualTap`, `uiInventory`, `uiScanExport`,
 * `analyzeScreen`, `omniScan`, `assertVisualState`, the `-custom:ai-text` and `-custom:ai-icon`
 * locators with their virtual elements, and `verify-locator`.
 *
 * Everything reaches the device through the session's own tunnel (screenshot, window rect, W3C
 * pointer actions), as the Hub's own requests: no failure screenshot is taken for them. Argument
 * names, result fields and messages are the plugin's (ADR-0027).
 */
import { createHash } from 'crypto';
import sharp from 'sharp';
import type { AuditSink } from '../audit/AuditService';
import type { HubRequest } from '../healing/SelfHealing';
import { findText, type OcrWordBox } from './ocrTextMatch';
import type { OcrReader } from './ocr';
import type { AiResolver } from '../ai/AiSettingsService';
import {
  ModelVisionAi,
  SCREENSHOTS_WITHHELD,
  SESSION_WITHHELD,
  VisionAiError,
  type VisionAi,
} from './visionAi';

const W3C_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
export const VISION_LOCATORS = ['-custom:ai-text', '-custom:ai-icon'] as const;
export const MAX_VIRTUAL_ELEMENTS = 1_000;
const UI_INVENTORY_TTL_MS = 10_000;
/** The plugin's floor for an OCR find (its taps take any confidence). */
export const FIND_CONFIDENCE = 60;
/** A located icon is a 40 by 40 pixel box around the AI's point, as in the plugin. */
const ICON_BOX = 40;
export const ICON_CONFIDENCE = 0.85;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A W3C error the command answers with. */
export class VisionError extends Error {
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string, message: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

const invalid = (message: string) => new VisionError(400, 'invalid argument', message);
const unsupported = (message: string) => new VisionError(500, 'unsupported operation', message);

/** An element the Hub minted: a place on the screen, never one of Appium's. */
export interface VirtualElement {
  id: string;
  text?: string;
  rect: Rect;
  confidence: number;
}

export interface UiInventoryItem {
  text: string;
  color: string | null;
  position: string;
  aligned: 'aligned' | 'not aligned';
  above: string | null;
  below: string | null;
  icon: null;
  icon_color: null;
  icon_category: null;
}

/** One Appium session's vision state, kept with the Hub's session and dropped with it. */
export class VisionSession {
  private readonly elements = new Map<string, VirtualElement>();
  inventory: { hash: string; at: number; items: UiInventoryItem[] } | null = null;

  readonly orgId: string;
  /** The Xenon session id, for the audit trail. */
  readonly sessionId: string;
  readonly appiumId: string;
  readonly platform: string;
  /** `xenon:aiVision: false`: nothing of this session goes to the AI provider. */
  readonly aiWithheld: boolean;

  constructor(
    orgId: string,
    sessionId: string,
    appiumId: string,
    platform: string,
    aiWithheld = false,
  ) {
    this.orgId = orgId;
    this.sessionId = sessionId;
    this.appiumId = appiumId;
    this.platform = platform;
    this.aiWithheld = aiWithheld;
  }

  remember(element: VirtualElement): void {
    this.elements.set(element.id, element);
    while (this.elements.size > MAX_VIRTUAL_ELEMENTS) {
      this.elements.delete(this.elements.keys().next().value as string);
    }
  }

  get(id: string): VirtualElement | undefined {
    return this.elements.get(id);
  }

  get size(): number {
    return this.elements.size;
  }
}

/** Whether an element id is one the vision commands mint. */
export function isVirtualElementId(id: string): boolean {
  return id.startsWith('omni_');
}

export interface VisionDeps {
  ocr: OcrReader;
  /** Null when the lab sends nothing to an AI provider. */
  ai: VisionAi | null;
  /** Why `ai` is null, for the test. */
  aiOff: string;
  /**
   * The organisation's own provider (docs/adr/0043). When set, it decides per call and `ai` is
   * not used.
   */
  resolver?: AiResolver;
  /** Every AI call is recorded here, before the screenshot is sent (never the image). */
  audit?: AuditSink | null;
  now?: () => number;
  random?: () => number;
}

type Value = unknown;

export class VisionCommands {
  private readonly deps: VisionDeps;

  constructor(deps: VisionDeps) {
    this.deps = deps;
  }

  /** `xe:smartTap`: an icon or description is a visual tap, anything else a text tap. */
  async smartTap(s: VisionSession, request: HubRequest, args: any): Promise<Value> {
    const icon = firstText(args?.icon, args?.description);
    if (icon) return this.visualTap(s, request, args);
    return this.omniClick(s, request, args);
  }

  /** `xe:omniClick` (text) taps the index-th OCR match of the text; with an icon, a visual tap. */
  async omniClick(s: VisionSession, request: HubRequest, args: any): Promise<Value> {
    if (firstText(args?.icon, args?.description)) return this.visualTap(s, request, args);
    const text = typeof args?.text === 'string' ? args.text : '';
    if (!text.trim()) throw invalid('omniClick requires a non-empty "text" string');
    const index = args?.index === undefined ? 1 : Number(args.index);
    if (!Number.isInteger(index) || index < 1) throw invalid('index must be >= 1');
    const png = await this.screenshot(s, request);
    const { words } = await this.deps.ocr.read(png);
    const matches = findText(words, text).sort(
      (a, b) => b.confidence - a.confidence || a.y0 - b.y0 || a.x0 - b.x0,
    );
    if (matches.length === 0) {
      return { clicked: false, message: `No OCR match found for text "${text}"` };
    }
    const pick = matches[Math.min(index, matches.length) - 1];
    const rect = toDriverRect(boxRect(pick), await this.scaleOf(s, request, png));
    const point = centre(rect);
    await this.tap(s, request, point, 120);
    return {
      clicked: true,
      message: `Clicked OCR match for "${text}"`,
      target: {
        text: pick.text,
        index,
        x: point.x,
        y: point.y,
        rect,
        confidence: pick.confidence / 100,
      },
    };
  }

  /** `xe:visualTap`: taps the centre of what the AI located for the description. */
  async visualTap(s: VisionSession, request: HubRequest, args: any): Promise<Value> {
    const icon = firstText(args?.icon, args?.description);
    if (!icon) throw invalid('visualTap requires a non-empty "icon" or "description" string');
    const ai = await this.aiFor(s);
    const png = await this.screenshot(s, request);
    await this.auditAi(s, 'locate', ai);
    const point = await this.aiCall(() => ai.locate(png, icon));
    if (!point) return { clicked: false, message: `No visual match found for icon "${icon}"` };
    const scale = await this.scaleOf(s, request, png);
    const rect = toDriverRect(iconRect(point), scale);
    // The AI's own point, not the centre of a box clamped at the screen's edge.
    const at = { x: Math.round(point.x / scale.x), y: Math.round(point.y / scale.y) };
    await this.tap(s, request, at, 120);
    return {
      clicked: true,
      message: `Clicked visual match for "${icon}"`,
      target: { text: icon, index: 1, x: at.x, y: at.y, rect, confidence: ICON_CONFIDENCE },
    };
  }

  /**
   * `xe:uiInventory`: the words on screen, most confident first, each with its colour, where it
   * sits by thirds, and its neighbours. In the screenshot's pixels, as in the plugin. The same
   * screen read again within 10 s is not read twice.
   */
  async uiInventory(s: VisionSession, request: HubRequest, args: any): Promise<Value> {
    const max = Math.max(1, Math.min(1_000, Number(args?.maxItems ?? 200) || 200));
    const png = await this.screenshot(s, request);
    const hash = createHash('sha1').update(png).digest('hex');
    const now = (this.deps.now ?? Date.now)();
    const cached = s.inventory;
    if (cached && cached.hash === hash && now - cached.at < UI_INVENTORY_TTL_MS) {
      return cached.items.slice(0, max);
    }
    const { width, height } = await imageSize(png);
    const { words } = await this.deps.ocr.read(png);
    const pixels = await pixelsOf(png);
    const sorted = [...words].sort((a, b) => b.confidence - a.confidence).slice(0, 1_000);
    const items: UiInventoryItem[] = [];
    for (const word of sorted) {
      items.push({
        text: word.text,
        color: colourOf(pixels, word),
        position: positionOf(word, width, height),
        aligned: alignedOf(word, sorted),
        above: neighbour(word, sorted, 'above'),
        below: neighbour(word, sorted, 'below'),
        icon: null,
        icon_color: null,
        icon_category: null,
      });
    }
    s.inventory = { hash, at: now, items };
    return items.slice(0, max);
  }

  /**
   * `xe:analyzeScreen`: the OCR text and words, and the AI's description when the lab sends
   * screenshots. An AI failure is reported in `ai_insights_error`; the OCR result stays.
   */
  async analyzeScreen(s: VisionSession, request: HubRequest): Promise<Value> {
    const timestamp = new Date((this.deps.now ?? Date.now)()).toISOString();
    let png: Buffer;
    let ocr: Awaited<ReturnType<OcrReader['read']>>;
    try {
      png = await this.screenshot(s, request);
      ocr = await this.deps.ocr.read(png);
    } catch (err) {
      return { status: 'error', message: (err as Error).message };
    }
    const result: Record<string, unknown> = {
      timestamp,
      ocr: {
        text: ocr.text,
        words: ocr.words.map((w) => ({
          text: w.text,
          confidence: w.confidence,
          bbox: { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 },
        })),
      },
      ai_insights: null,
    };
    try {
      const ai = await this.aiFor(s);
      await this.auditAi(s, 'describe', ai);
      result.ai_insights = await this.aiCall(() => ai.describe(png));
    } catch (err) {
      result.ai_insights_error = (err as Error).message;
    }
    return result;
  }

  /** `xe:assertVisualState`: whether the condition holds on screen, by the AI. Never a guess. */
  async assertVisualState(s: VisionSession, request: HubRequest, args: unknown[]): Promise<Value> {
    const arg: any = args[0];
    const condition = typeof arg === 'string' ? arg : arg?.instruction;
    if (typeof condition !== 'string' || !condition.trim()) {
      throw invalid('assertVisualState needs the condition to check, as a string or {instruction}');
    }
    const ai = await this.aiFor(s);
    let png: Buffer;
    try {
      png = await this.screenshot(s, request);
    } catch {
      throw new VisionError(
        500,
        'unknown error',
        'No screenshot could be taken, so the condition was not checked',
      );
    }
    await this.auditAi(s, 'check', ai);
    const verdict = await this.aiCall(() => ai.check(png, condition.trim()));
    return { result: verdict.result, message: verdict.reason };
  }

  /**
   * A `-custom:ai-text` (OCR, over 60% sure, reading order) or `-custom:ai-icon` (AI) find.
   * Each match becomes a virtual element of this session.
   */
  async find(
    s: VisionSession,
    request: HubRequest,
    strategy: string,
    selector: string,
    many: boolean,
  ): Promise<Value> {
    if (!selector.trim()) throw invalid(`${strategy} needs a non-empty selector`);
    // Refused before anything is captured when the find needs AI this session may not use.
    const ai = strategy === '-custom:ai-text' ? null : await this.aiFor(s);
    const png = await this.screenshot(s, request);
    const found: VirtualElement[] = [];
    if (strategy === '-custom:ai-text') {
      const { words } = await this.deps.ocr.read(png);
      const matches = findText(words, selector).filter((m) => m.confidence > FIND_CONFIDENCE);
      const scale = matches.length ? await this.scaleOf(s, request, png) : null;
      for (const m of matches) {
        found.push({
          id: this.newId('omni_ocr_'),
          text: m.text,
          rect: toDriverRect(boxRect(m), scale!),
          confidence: m.confidence / 100,
        });
      }
    } else if (ai) {
      await this.auditAi(s, 'locate', ai);
      const point = await this.aiCall(() => ai.locate(png, selector));
      if (point) {
        found.push({
          id: this.newId('omni_ai_'),
          rect: toDriverRect(iconRect(point), await this.scaleOf(s, request, png)),
          confidence: ICON_CONFIDENCE,
        });
      }
    }
    for (const el of found) s.remember(el);
    const refs = found.map((el) => ({ ELEMENT: el.id, [W3C_ELEMENT]: el.id }));
    if (many) return refs;
    if (refs.length === 0) {
      throw new VisionError(
        404,
        'no such element',
        `Xenon found nothing on the screen matching ${strategy} "${selector}".`,
      );
    }
    return refs[0];
  }

  /**
   * A command on a virtual element: click, rect, location, size, displayed, enabled, text and
   * send keys. Anything else, or another session's element, is refused.
   */
  async element(
    s: VisionSession,
    request: HubRequest,
    method: string,
    id: string,
    command: string,
    body: string | undefined,
  ): Promise<Value> {
    const el = s.get(id);
    if (!el) throw new VisionError(404, 'no such element', `Xenon has no element ${id}.`);
    const key = `${method} ${command}`;
    switch (key) {
      case 'POST /click':
        await this.tap(s, request, centre(el.rect), 100);
        return null;
      case 'GET /rect':
        return el.rect;
      case 'GET /location':
        return { x: el.rect.x, y: el.rect.y };
      case 'GET /size':
        return { width: el.rect.width, height: el.rect.height };
      case 'GET /displayed':
      case 'GET /enabled':
        return true;
      case 'GET /text':
        if (el.text === undefined) {
          throw unsupported(
            `Element ${id} was found by AI vision, which reads no text; find it with -custom:ai-text to read it.`,
          );
        }
        return el.text;
      case 'POST /value': {
        const text = textOf(body);
        await this.tap(s, request, centre(el.rect), 100);
        const active = valueOf(await request('GET', `/session/${s.appiumId}/element/active`));
        const focused = active?.[W3C_ELEMENT] ?? active?.ELEMENT;
        if (typeof focused !== 'string') {
          throw new VisionError(
            400,
            'element not interactable',
            `Tapping ${id} focused no field, so nothing was typed.`,
          );
        }
        await expectOk(
          request(
            'POST',
            `/session/${s.appiumId}/element/${focused}/value`,
            JSON.stringify({ text, value: [...text] }),
          ),
        );
        return null;
      }
      default:
        throw unsupported(
          `Xenon's element ${id} answers click, rect, location, size, displayed, enabled, text ` +
            'and value only.',
        );
    }
  }

  /**
   * The plugin's `verify-locator`: a real find through Appium, the rect when exactly one element
   * matches, and an action only then.
   */
  async verifyLocator(s: VisionSession, request: HubRequest, body: any): Promise<Value> {
    const now = this.deps.now ?? Date.now;
    const started = now();
    const action: 'none' | 'tap' | 'clear' | 'sendKeys' = ['tap', 'clear', 'sendKeys'].includes(
      body?.action,
    )
      ? body.action
      : 'none';
    const strategy = typeof body?.strategy === 'string' ? body.strategy : '';
    const selector = typeof body?.selector === 'string' ? body.selector : '';
    const elapsed = () => now() - started;
    if (!strategy || !selector) {
      return {
        found: false,
        count: 0,
        actionPerformed: 'none',
        error: 'strategy and selector are both required',
        elapsedMs: elapsed(),
      };
    }
    const answer = await request(
      'POST',
      `/session/${s.appiumId}/elements`,
      JSON.stringify({ using: strategy, value: selector }),
    );
    const parsed = parse(answer.reply.body);
    if (answer.reply.status !== 200) {
      return {
        found: false,
        count: 0,
        actionPerformed: 'none',
        error: String(parsed?.value?.message ?? `Appium answered ${answer.reply.status}`),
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
      const r = valueOf(await request('GET', `/session/${s.appiumId}/element/${id}/rect`));
      if (r && typeof r.x === 'number') rect = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    const base = { found: true, count, ...(rect ? { rect } : {}), actionPerformed: 'none' };
    if (action === 'none') return { ...base, elapsedMs: elapsed() };
    if (count > 1) {
      return {
        ...base,
        actionError: `Refusing to ${action}: ${count} elements match. Narrow the locator first.`,
        elapsedMs: elapsed(),
      };
    }
    if (typeof id !== 'string') {
      return {
        ...base,
        actionError: 'Driver returned an element without an id',
        elapsedMs: elapsed(),
      };
    }
    const path =
      action === 'tap'
        ? `/session/${s.appiumId}/element/${id}/click`
        : action === 'clear'
          ? `/session/${s.appiumId}/element/${id}/clear`
          : `/session/${s.appiumId}/element/${id}/value`;
    const text = typeof body?.text === 'string' ? body.text : '';
    const done = await request(
      'POST',
      path,
      action === 'sendKeys' ? JSON.stringify({ text, value: [...text] }) : '{}',
    );
    if (done.reply.status !== 200) {
      return {
        ...base,
        actionError: String(
          parse(done.reply.body)?.value?.message ?? `Appium answered ${done.reply.status}`,
        ),
        elapsedMs: elapsed(),
      };
    }
    return { ...base, actionPerformed: action, elapsedMs: elapsed() };
  }

  // ---------------------------------------------------------------------------------------------

  private async auditAi(s: VisionSession, kind: 'locate' | 'describe' | 'check', ai: VisionAi) {
    await this.deps.audit?.record({
      orgId: s.orgId,
      action: 'session.ai_vision',
      target: { type: 'session', id: s.sessionId },
      detail: { kind, provider: ai.provider ?? 'unknown', model: ai.model },
    });
  }

  /**
   * The plugin's `test-locator`: what a `-custom:ai-*` find would return, with each element's
   * text, rect and confidence. The elements are kept, so a test may act on them.
   */
  async testLocator(s: VisionSession, request: HubRequest, body: any): Promise<Value> {
    const strategy = String(body?.strategy ?? '');
    if (!(VISION_LOCATORS as readonly string[]).includes(strategy)) {
      throw invalid(`Unsupported AI strategy: ${strategy || '(none)'}`);
    }
    const refs = (await this.find(
      s,
      request,
      strategy,
      String(body?.selector ?? ''),
      true,
    )) as any[];
    return refs.map((r) => {
      const el = s.get(r.ELEMENT)!;
      return {
        id: el.id,
        ...(el.text !== undefined ? { text: el.text } : {}),
        rect: el.rect,
        confidence: el.confidence,
      };
    });
  }

  private async aiFor(s: VisionSession): Promise<VisionAi> {
    if (s.aiWithheld) throw unsupported(SESSION_WITHHELD);
    if (this.deps.resolver) {
      const found = await this.deps.resolver.resolve(s.orgId);
      if (!('ai' in found)) throw unsupported(found.off);
      if (!found.ai.sendScreenshots) throw unsupported(SCREENSHOTS_WITHHELD);
      return new ModelVisionAi(found.ai.target);
    }
    if (!this.deps.ai) throw unsupported(this.deps.aiOff);
    return this.deps.ai;
  }

  private async aiCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof VisionAiError) throw new VisionError(500, 'unknown error', err.message);
      throw err;
    }
  }

  private async screenshot(s: VisionSession, request: HubRequest): Promise<Buffer> {
    const answer = await request('GET', `/session/${s.appiumId}/screenshot`);
    const value = answer.reply.status === 200 ? parse(answer.reply.body)?.value : null;
    if (typeof value !== 'string' || !value) {
      throw new VisionError(500, 'unknown error', 'The screen could not be captured');
    }
    return Buffer.from(value, 'base64');
  }

  private scaleOf(
    s: VisionSession,
    request: HubRequest,
    png: Buffer,
  ): Promise<{ x: number; y: number }> {
    return screenScale(s.platform, s.appiumId, request, png);
  }

  private async tap(
    s: VisionSession,
    request: HubRequest,
    at: { x: number; y: number },
    pauseMs: number,
  ): Promise<void> {
    await expectOk(
      request(
        'POST',
        `/session/${s.appiumId}/actions`,
        JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x: at.x, y: at.y },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: pauseMs },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      ),
    );
    await request('DELETE', `/session/${s.appiumId}/actions`).catch(() => undefined);
  }

  private newId(prefix: string): string {
    return newVirtualId(prefix, this.deps.now, this.deps.random);
  }
}

/**
 * A virtual element's id. Every Hub-minted id starts `omni_`, which is how `/wd/hub` tells them
 * from Appium's and routes them to `VisionCommands.element`.
 */
export function newVirtualId(
  prefix: string,
  now: () => number = Date.now,
  random: () => number = Math.random,
): string {
  if (!isVirtualElementId(prefix)) throw new Error(`virtual ids start with omni_: ${prefix}`);
  return `${prefix}${now()}_${random().toString(36).slice(2, 10).padEnd(8, '0')}`;
}

/**
 * Screenshot pixels per driver unit: 1 on Android; on iOS the screenshot's width over the
 * window's, since Appium's coordinates there are points. Unreadable, it throws, and nothing is
 * tapped.
 */
export async function screenScale(
  platform: string,
  appiumId: string,
  request: HubRequest,
  png: Buffer,
): Promise<{ x: number; y: number }> {
  if (!/^(ios|tvos)$/i.test(platform)) return { x: 1, y: 1 };
  const { width, height } = await imageSize(png);
  let win = valueOf(await request('GET', `/session/${appiumId}/window/rect`));
  if (!(win?.width > 0 && win?.height > 0)) {
    win = valueOf(await request('GET', `/session/${appiumId}/window/size`));
  }
  const x = width / Number(win?.width);
  const y = height / Number(win?.height);
  if (!(Number.isFinite(x) && x > 0 && Number.isFinite(y) && y > 0)) {
    throw new VisionError(
      500,
      'unknown error',
      "The device's window size could not be read, so nothing was tapped",
    );
  }
  return { x, y };
}

// -------------------------------------------------------------------------------------------------

function firstText(...values: unknown[]): string | null {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function parse(body: string): any {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function valueOf(answer: { reply: { status: number; body: string } }): any {
  return answer.reply.status === 200 ? parse(answer.reply.body)?.value : null;
}

async function expectOk(
  answer: Promise<{ reply: { status: number; body: string } }>,
): Promise<void> {
  const { reply } = await answer;
  if (reply.status === 200) return;
  const value = parse(reply.body)?.value;
  throw new VisionError(
    reply.status,
    String(value?.error ?? 'unknown error'),
    String(value?.message ?? `Appium answered ${reply.status}`),
  );
}

function textOf(body: string | undefined): string {
  const parsed = parse(body ?? '');
  if (typeof parsed?.text === 'string') return parsed.text;
  if (Array.isArray(parsed?.value)) return parsed.value.join('');
  throw invalid('send keys needs "text"');
}

export function boxRect(b: { x0: number; y0: number; x1: number; y1: number }): Rect {
  return { x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 };
}

export function iconRect(p: { x: number; y: number }): Rect {
  return { x: p.x - ICON_BOX / 2, y: p.y - ICON_BOX / 2, width: ICON_BOX, height: ICON_BOX };
}

/** A rect in screenshot pixels as the driver's units, rounded and kept on screen. */
export function toDriverRect(r: Rect, scale: { x: number; y: number }): Rect {
  return {
    x: Math.max(0, Math.round(r.x / scale.x)),
    y: Math.max(0, Math.round(r.y / scale.y)),
    width: Math.max(1, Math.round(r.width / scale.x)),
    height: Math.max(1, Math.round(r.height / scale.y)),
  };
}

function centre(r: Rect): { x: number; y: number } {
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
}

export async function imageSize(png: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(png)
    .metadata()
    .catch(() => null);
  if (!meta?.width || !meta?.height) {
    throw new VisionError(500, 'unknown error', 'The screenshot could not be read');
  }
  return { width: meta.width, height: meta.height };
}

/** "top left" .. "bottom right", by thirds of the screen. */
export function positionOf(w: OcrWordBox, width: number, height: number): string {
  const cx = (w.x0 + w.x1) / 2;
  const cy = (w.y0 + w.y1) / 2;
  const row = cy < height / 3 ? 'top' : cy < (2 * height) / 3 ? 'middle' : 'bottom';
  const col = cx < width / 3 ? 'left' : cx < (2 * width) / 3 ? 'center' : 'right';
  return `${row} ${col}`;
}

function alignedOf(w: OcrWordBox, all: OcrWordBox[]): 'aligned' | 'not aligned' {
  const cy = (w.y0 + w.y1) / 2;
  const level = all.filter((o) => Math.abs((o.y0 + o.y1) / 2 - cy) <= 10).length;
  return level >= 2 ? 'aligned' : 'not aligned';
}

/** The nearest word straight above or below (overlapping horizontally), or null. */
function neighbour(w: OcrWordBox, all: OcrWordBox[], side: 'above' | 'below'): string | null {
  let best: OcrWordBox | null = null;
  let bestGap = Infinity;
  for (const o of all) {
    if (o === w || Math.min(o.x1, w.x1) - Math.max(o.x0, w.x0) <= 0) continue;
    const gap = side === 'above' ? w.y0 - o.y1 : o.y0 - w.y1;
    if (gap >= 0 && gap < bestGap) {
      best = o;
      bestGap = gap;
    }
  }
  return best?.text ?? null;
}

/** The plugin's colour buckets for the average colour of a word's box. */
export function colourName(r: number, g: number, b: number): string {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const v = max / 255;
  const s = max === 0 ? 0 : delta / max;
  if (s < 0.15) return v > 0.85 ? 'white' : v < 0.2 ? 'black' : 'gray';
  let h: number;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h = Math.round(h * 60);
  if (h < 0) h += 360;
  if (h < 15 || h >= 345) return 'red';
  if (h < 45) return 'orange';
  if (h < 70) return 'yellow';
  if (h < 170) return 'green';
  if (h < 200) return 'cyan';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}

/** The screenshot as RGB pixels, decoded once for every word's colour. */
async function pixelsOf(
  png: Buffer,
): Promise<{ data: Buffer; width: number; height: number } | null> {
  try {
    const { data, info } = await sharp(png)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch {
    return null;
  }
}

/** The colour name of a word's box: the average of an 8 by 8 grid of its pixels. */
export function colourOf(
  pixels: { data: Buffer; width: number; height: number } | null,
  w: OcrWordBox,
): string | null {
  if (!pixels) return null;
  const left = Math.max(0, Math.min(pixels.width - 1, Math.floor(w.x0)));
  const top = Math.max(0, Math.min(pixels.height - 1, Math.floor(w.y0)));
  const right = Math.max(left + 1, Math.min(pixels.width, Math.ceil(w.x1)));
  const bottom = Math.max(top + 1, Math.min(pixels.height, Math.ceil(w.y1)));
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i < 8; i++) {
    const y = Math.min(bottom - 1, Math.floor(top + ((i + 0.5) * (bottom - top)) / 8));
    for (let j = 0; j < 8; j++) {
      const x = Math.min(right - 1, Math.floor(left + ((j + 0.5) * (right - left)) / 8));
      const at = (y * pixels.width + x) * 3;
      r += pixels.data[at];
      g += pixels.data[at + 1];
      b += pixels.data[at + 2];
      n++;
    }
  }
  return colourName(r / n, g / n, b / n);
}
