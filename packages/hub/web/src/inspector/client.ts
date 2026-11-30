/**
 * The live inspector's WebDriver and read-only calls with the transports passed in (docs/adr/0042):
 * `webdriver.ts` passes the dashboard's `wdFetch` and `hubFetch`, tests fakes.
 *
 * Its own Appium session goes through `/wd/hub`, where every command lands on the session's
 * timeline as a test's would. Attached to a running test instead (ADR-0042, amended 2026-11-29),
 * it reads the test's page source and window and runs finds through
 * `/xenon/api/v1/sessions/:id/inspect/*`, and every function that would act, or end the session,
 * refuses before anything is sent.
 */
import type { Locator, Platform, Rect } from './source';
import {
  attachedFindWith,
  attachedSourceWith,
  attachedStillRunning,
  attachedWindowWith,
  testLocatorWith,
  uiInventoryWith,
  wdCall,
  WebDriverError,
  type InventoryWord,
  type VisionMatch,
  type VisionStrategy,
  type WireFetch,
} from './wire';

const W3C_ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

export interface InspectorSession {
  /** Appium's id, in every WebDriver path. */
  appiumId: string;
  /** The Xenon session that holds the device's lease: the stream sends input under it. */
  sessionId: string;
  platform: Platform;
  /** Attached to a running test: reads only, and the session is the test's, never ended here. */
  attached?: boolean;
}

/** What an attached inspector refuses to do, before anything reaches the Hub. */
export class ReadOnlyError extends Error {
  constructor(what: string) {
    super(`${what}: the inspector is attached to a running test and reads only`);
  }
}

function writable(s: InspectorSession, what: string): void {
  if (s.attached) throw new ReadOnlyError(what);
}

/**
 * Attach to the running test of Xenon session `sessionId`. Nothing is sent until the first read,
 * which the Hub audits; reads then go to the test's own Appium session.
 */
export function attachInspection(sessionId: string, platform: Platform): InspectorSession {
  return { appiumId: '', sessionId, platform, attached: true };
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

/**
 * The inspector's calls over `wd` (the Hub's `/wd/hub`) and `api` (`/xenon/api`, for an attached
 * inspector's reads).
 */
export function makeInspectorClient(wd: WireFetch, api: WireFetch) {
  const call = <T = any>(method: string, path: string, body?: unknown) =>
    wdCall<T>(wd, method, path, body);

  /** Start an Appium session on the device for inspection: whatever is on screen, nothing reset. */
  async function startInspection(udid: string, platform: Platform): Promise<InspectorSession> {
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
  async function endInspection(s: InspectorSession): Promise<void> {
    // The test's session is the test's: detaching sends nothing.
    if (s.attached) return;
    await wd(`/session/${s.appiumId}`, { method: 'DELETE', keepalive: true }).catch(
      () => undefined,
    );
  }

  async function pageSource(s: InspectorSession): Promise<string> {
    if (s.attached) return attachedSourceWith(api, s.sessionId);
    return String((await call<string>('GET', `/session/${s.appiumId}/source`)).value ?? '');
  }

  /** The window in the driver's units: what the source's rects are in. */
  async function windowSize(s: InspectorSession): Promise<{ width: number; height: number }> {
    if (s.attached) return attachedWindowWith(api, s.sessionId);
    const { value } = await call<any>('GET', `/session/${s.appiumId}/window/rect`).catch(() =>
      call<any>('GET', `/session/${s.appiumId}/window/size`),
    );
    return { width: Number(value?.width), height: Number(value?.height) };
  }

  /** A locator run for real on the device, with an action only when it matches one element. */
  async function verifyLocator(
    s: InspectorSession,
    locator: Locator,
    action: VerifyResult['actionPerformed'] = 'none',
    text?: string,
  ): Promise<VerifyResult> {
    if (s.attached) {
      if (action !== 'none') throw new ReadOnlyError(action);
      return attachedFindWith(api, s.sessionId, locator);
    }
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
  async function elementText(s: InspectorSession, locator: Locator): Promise<string> {
    writable(s, 'Read text');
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
  async function pointer(
    s: InspectorSession,
    from: { x: number; y: number },
    to: { x: number; y: number } | null,
    holdMs: number,
  ): Promise<void> {
    writable(s, 'Touch');
    const actions: object[] = [
      { type: 'pointerMove', duration: 0, x: Math.round(from.x), y: Math.round(from.y) },
      { type: 'pointerDown', button: 0 },
      // A swipe moves at once: holding first would press what is under the finger.
      ...(holdMs > 0 ? [{ type: 'pause', duration: holdMs }] : []),
    ];
    if (to)
      actions.push({
        type: 'pointerMove',
        duration: 250,
        x: Math.round(to.x),
        y: Math.round(to.y),
      });
    actions.push({ type: 'pointerUp', button: 0 });
    await call('POST', `/session/${s.appiumId}/actions`, {
      actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions }],
    });
    await call('DELETE', `/session/${s.appiumId}/actions`).catch(() => undefined);
  }

  async function back(s: InspectorSession): Promise<void> {
    writable(s, 'Back');
    await call('POST', `/session/${s.appiumId}/back`);
  }

  /**
   * What an OCR (`-custom:ai-text`) or AI (`-custom:ai-icon`) find returns on the screen now, with
   * rects in the driver's units (ADR-0041). Refused with the Hub's reason when the organisation has
   * no AI provider or withholds screenshots (an icon find only).
   */
  async function testLocator(
    s: InspectorSession,
    strategy: VisionStrategy,
    selector: string,
  ): Promise<VisionMatch[]> {
    writable(s, 'Find by text or description');
    return testLocatorWith(wd, s.appiumId, strategy, selector);
  }

  /** The words OCR reads on the screen now, most confident first. */
  async function uiInventory(s: InspectorSession, maxItems?: number): Promise<InventoryWord[]> {
    writable(s, 'Words on screen');
    return uiInventoryWith(wd, s.appiumId, maxItems);
  }

  /** A cheap command that keeps the session and its lease alive while the inspector is open. */
  async function keepAlive(s: InspectorSession): Promise<void> {
    // Attached, nothing needs keeping alive: only whether the test still runs is asked, of the
    // Hub's session record, so the test's Appium session is not touched.
    if (s.attached) return attachedStillRunning(api, s.sessionId);
    await windowSize(s);
  }

  return {
    startInspection,
    endInspection,
    pageSource,
    windowSize,
    verifyLocator,
    elementText,
    pointer,
    back,
    testLocator,
    uiInventory,
    keepAlive,
  };
}

export type InspectorClient = ReturnType<typeof makeInspectorClient>;
