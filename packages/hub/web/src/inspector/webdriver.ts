/**
 * The live inspector's Appium session (docs/adr/0042), driven through the Hub's `/wd/hub` with the
 * viewer's own credential. Every command lands on the session's timeline, as a test's would.
 */
import { wdFetch } from '../api';
import type { Locator, Platform, Rect } from './source';
import {
  testLocatorWith,
  uiInventoryWith,
  wdCall,
  WebDriverError,
  type InventoryWord,
  type VisionMatch,
  type VisionStrategy,
  type WireFetch,
} from './wire';

export { WebDriverError };
export type { InventoryWord, VisionMatch, VisionStrategy };

const W3C_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

const fetcher: WireFetch = (path, init) => wdFetch(path, init);

const call = <T = any>(method: string, path: string, body?: unknown) =>
  wdCall<T>(fetcher, method, path, body);

export interface InspectorSession {
  /** Appium's id, in every WebDriver path. */
  appiumId: string;
  /** The Xenon session that holds the device's lease: the stream sends input under it. */
  sessionId: string;
  platform: Platform;
}

/** Start an Appium session on the device for inspection: whatever is on screen, nothing reset. */
export async function startInspection(udid: string, platform: Platform): Promise<InspectorSession> {
  const { value, headers } = await call<any>('POST', '/session', {
    capabilities: {
      alwaysMatch: {
        platformName: platform === 'ios' ? 'iOS' : 'Android',
        'appium:udid': udid,
        'appium:noReset': true,
        'appium:newCommandTimeout': 300,
        'xenon:name': 'Inspector',
        // A device just released may still be cleaning; wait for it rather than fail at once.
        'xenon:queueTimeoutMs': 120_000,
      },
    },
  });
  const appiumId = value?.sessionId;
  const sessionId = headers.get('X-Xenon-Session-Id');
  if (typeof appiumId !== 'string' || !sessionId) {
    throw new WebDriverError(500, 'session not created', 'The Hub did not name the new session');
  }
  return { appiumId, sessionId, platform };
}

/**
 * End the session. `keepalive` lets the request finish while the page unloads: a plain fetch
 * started from `pagehide` is cancelled with the page, and the device would stay leased.
 */
export async function endInspection(s: InspectorSession): Promise<void> {
  await wdFetch(`/session/${s.appiumId}`, { method: 'DELETE', keepalive: true }).catch(
    () => undefined,
  );
}

export async function pageSource(s: InspectorSession): Promise<string> {
  return String((await call<string>('GET', `/session/${s.appiumId}/source`)).value ?? '');
}

/** The window in the driver's units: what the source's rects are in. */
export async function windowSize(s: InspectorSession): Promise<{ width: number; height: number }> {
  const { value } = await call<any>('GET', `/session/${s.appiumId}/window/rect`).catch(() =>
    call<any>('GET', `/session/${s.appiumId}/window/size`),
  );
  return { width: Number(value?.width), height: Number(value?.height) };
}

export interface VerifyResult {
  found: boolean;
  count: number;
  rect?: Rect;
  actionPerformed: 'none' | 'tap' | 'clear' | 'sendKeys';
  actionError?: string;
  error?: string;
  elapsedMs: number;
}

/** A locator run for real on the device, with an action only when it matches one element. */
export async function verifyLocator(
  s: InspectorSession,
  locator: Locator,
  action: VerifyResult['actionPerformed'] = 'none',
  text?: string,
): Promise<VerifyResult> {
  return (
    await call<VerifyResult>('POST', `/session/${s.appiumId}/xenon/verify-locator`, {
      strategy: locator.strategy,
      selector: locator.selector,
      action,
      ...(text !== undefined ? { text } : {}),
    })
  ).value;
}

/** The element's text as Appium reads it, through a locator that matches it alone. */
export async function elementText(s: InspectorSession, locator: Locator): Promise<string> {
  const { value } = await call<any>('POST', `/session/${s.appiumId}/element`, {
    using: locator.strategy,
    value: locator.selector,
  });
  const id = value?.[W3C_ELEMENT] ?? value?.ELEMENT;
  return String(
    (await call<string>('GET', `/session/${s.appiumId}/element/${id}/text`)).value ?? '',
  );
}

/** One finger: press at `from`, hold, move to `to` (or stay), lift. */
export async function pointer(
  s: InspectorSession,
  from: { x: number; y: number },
  to: { x: number; y: number } | null,
  holdMs: number,
): Promise<void> {
  const actions: object[] = [
    { type: 'pointerMove', duration: 0, x: Math.round(from.x), y: Math.round(from.y) },
    { type: 'pointerDown', button: 0 },
    // A swipe moves at once: holding first would press what is under the finger.
    ...(holdMs > 0 ? [{ type: 'pause', duration: holdMs }] : []),
  ];
  if (to)
    actions.push({ type: 'pointerMove', duration: 250, x: Math.round(to.x), y: Math.round(to.y) });
  actions.push({ type: 'pointerUp', button: 0 });
  await call('POST', `/session/${s.appiumId}/actions`, {
    actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions }],
  });
  await call('DELETE', `/session/${s.appiumId}/actions`).catch(() => undefined);
}

export async function back(s: InspectorSession): Promise<void> {
  await call('POST', `/session/${s.appiumId}/back`);
}

/**
 * What an OCR (`-custom:ai-text`) or AI (`-custom:ai-icon`) find returns on the screen now, with
 * rects in the driver's units (ADR-0041). Refused with the Hub's reason when the organisation has
 * no AI provider or withholds screenshots (an icon find only).
 */
export function testLocator(
  s: InspectorSession,
  strategy: VisionStrategy,
  selector: string,
): Promise<VisionMatch[]> {
  return testLocatorWith(fetcher, s.appiumId, strategy, selector);
}

/** The words OCR reads on the screen now, most confident first. */
export function uiInventory(s: InspectorSession, maxItems?: number): Promise<InventoryWord[]> {
  return uiInventoryWith(fetcher, s.appiumId, maxItems);
}

/** A cheap command that keeps the session and its lease alive while the inspector is open. */
export async function keepAlive(s: InspectorSession): Promise<void> {
  await windowSize(s);
}
