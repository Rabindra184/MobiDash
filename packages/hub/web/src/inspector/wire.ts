/**
 * The live inspector's WebDriver calls, with the transport passed in (docs/adr/0042): the
 * dashboard passes `wdFetch`, tests a fake. Nothing here needs the browser.
 */
import type { Rect } from './source';

/** What the inspector needs of a `fetch` response. */
export interface WireResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}

export type WireFetch = (
  path: string,
  init: { method: string; body?: string; keepalive?: boolean },
) => Promise<WireResponse>;

export class WebDriverError extends Error {
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string, message: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

/** One WebDriver command: its `value`, or a `WebDriverError` with the Hub's own message. */
export async function wdCall<T = any>(
  fetcher: WireFetch,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ value: T; headers: WireResponse['headers'] }> {
  const res = await fetcher(path, {
    method,
    ...(body !== undefined
      ? { body: JSON.stringify(body) }
      : method === 'POST'
        ? { body: '{}' }
        : {}),
  });
  const raw = await res.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const v = parsed?.value ?? {};
    throw new WebDriverError(
      res.status,
      String(v.error ?? 'unknown error'),
      String(v.message ?? `The Hub answered ${res.status}`),
    );
  }
  return { value: parsed?.value as T, headers: res.headers };
}

/** The Hub's OCR and AI locators (ADR-0041): words read on screen, or a described icon. */
export type VisionStrategy = '-custom:ai-text' | '-custom:ai-icon';

/** One match of a vision find, in the driver's units like the page source's rects. */
export interface VisionMatch {
  id: string;
  text?: string;
  rect: Rect;
  confidence: number;
}

/**
 * What a `-custom:ai-*` find returns on the screen now (`POST .../xenon/test-locator`). No match
 * is an empty list; a find the Hub may not run (no AI provider, screenshots withheld) is a
 * `WebDriverError` carrying its reason.
 */
export async function testLocatorWith(
  fetcher: WireFetch,
  appiumId: string,
  strategy: VisionStrategy,
  selector: string,
): Promise<VisionMatch[]> {
  const { value } = await wdCall<any>(fetcher, 'POST', `/session/${appiumId}/xenon/test-locator`, {
    strategy,
    selector,
  });
  if (!Array.isArray(value)) return [];
  return value
    .filter((m) => m && typeof m.id === 'string' && m.rect)
    .map((m) => ({
      id: m.id,
      ...(typeof m.text === 'string' ? { text: m.text } : {}),
      rect: {
        x: Number(m.rect.x),
        y: Number(m.rect.y),
        width: Number(m.rect.width),
        height: Number(m.rect.height),
      },
      confidence: Number(m.confidence),
    }));
}

/** A word read on screen by `xe:uiInventory`; where it sits is in thirds, not a rect. */
export interface InventoryWord {
  text: string;
  position: string;
}

/** The words on screen, most confident first, each once (`POST .../xenon/ui-inventory`). */
export async function uiInventoryWith(
  fetcher: WireFetch,
  appiumId: string,
  maxItems = 60,
): Promise<InventoryWord[]> {
  const { value } = await wdCall<any>(fetcher, 'POST', `/session/${appiumId}/xenon/ui-inventory`, {
    maxItems,
  });
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: InventoryWord[] = [];
  for (const item of value) {
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push({ text, position: String(item.position ?? '') });
  }
  return out;
}

/**
 * A read of an inspector attached to a running test refused by the Hub (ADR-0042, amended
 * 2026-11-29): 409 once the test has ended, 429 while another read runs or reads come too fast.
 */
export class InspectReadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** True when a read failed because the test it was attached to is no longer running. */
export const testEnded = (err: unknown): boolean =>
  err instanceof InspectReadError && (err.status === 409 || err.status === 404);

/** True when a read was refused only for now: another read was running, or reads came too fast. */
export const readLater = (err: unknown): boolean =>
  err instanceof InspectReadError && err.status === 429;

/** What a find of an attached inspector answers: matches, and the rect when there is one. */
export interface AttachedFind {
  found: boolean;
  count: number;
  rect?: Rect;
  actionPerformed: 'none';
  error?: string;
  elapsedMs: number;
}

async function inspectCall<T>(
  fetcher: WireFetch,
  method: 'GET' | 'POST',
  sessionId: string,
  what: 'source' | 'window' | 'find',
  body?: unknown,
): Promise<T> {
  const res = await fetcher(`/v1/sessions/${encodeURIComponent(sessionId)}/inspect/${what}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new InspectReadError(
      res.status,
      String(parsed?.error ?? 'error'),
      String(parsed?.message ?? parsed?.error ?? `The Hub answered ${res.status}`),
    );
  }
  return parsed as T;
}

/** The page source of the screen a running test is on. */
export async function attachedSourceWith(fetcher: WireFetch, sessionId: string): Promise<string> {
  const { source } = await inspectCall<{ source: string }>(fetcher, 'GET', sessionId, 'source');
  return String(source ?? '');
}

/** The running test's window in the driver's units. */
export async function attachedWindowWith(
  fetcher: WireFetch,
  sessionId: string,
): Promise<{ width: number; height: number }> {
  const w = await inspectCall<any>(fetcher, 'GET', sessionId, 'window');
  return { width: Number(w?.width), height: Number(w?.height) };
}

/** How many elements a locator matches in a running test; only the locator is ever sent. */
export async function attachedFindWith(
  fetcher: WireFetch,
  sessionId: string,
  locator: { strategy: string; selector: string },
): Promise<AttachedFind> {
  return inspectCall<AttachedFind>(fetcher, 'POST', sessionId, 'find', {
    strategy: locator.strategy,
    selector: locator.selector,
  });
}

/**
 * Throws a 409 `InspectReadError` once the test is no longer running, from the Hub's session
 * record (`GET /v1/sessions/:id`): asking sends nothing to the test's Appium session.
 */
export async function attachedStillRunning(fetcher: WireFetch, sessionId: string): Promise<void> {
  const res = await fetcher(`/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'GET' });
  const raw = await res.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (res.status === 404) throw new InspectReadError(404, 'unknown_session', 'unknown session');
  if (!res.ok) return; // Not known to have ended: the next read will say.
  if (parsed?.status !== 'ALLOCATED') {
    throw new InspectReadError(409, 'session_ended', 'The test has ended');
  }
}
