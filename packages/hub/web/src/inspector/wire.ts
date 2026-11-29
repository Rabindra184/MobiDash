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
