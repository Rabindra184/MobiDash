/**
 * The pure half of `xenon:actionEffect`: which commands are checked, how a page source becomes a
 * signature, whether the Hub could see where an action landed, and whether typed text arrived.
 * No I/O: the checker and AutomationService feed it what they read and keep none of it. Page
 * source and typed text never leave these functions except as a hash or a verdict.
 */
import { createHash } from 'node:crypto';
import { parseSource, type Platform, type SourceNode } from '../healing/locatorMatch';

export type EffectResult = 'changed' | 'no_effect' | 'unknown';
export type EffectReason =
  | 'blind'
  | 'webview'
  | 'read_failed'
  | 'timeout'
  | 'budget'
  | 'late'
  | 'unsupported';
export type TypedCheck = 'matched' | 'mismatch' | 'unreadable';

export interface EffectOutcome {
  result: EffectResult;
  reason: EffectReason | null;
  typed: TypedCheck | null;
  ms: number;
}

export interface ActionEffectProps {
  enabled: boolean;
  settleMs: number;
}

export const ACTION_EFFECT_DEFAULTS: ActionEffectProps = { enabled: false, settleMs: 1000 };

/** How often an unchanged screen is read again while waiting for an effect to show. */
export const SETTLE_INTERVAL_MS = 200;
/** One page-source (or rect, or attribute) read. */
export const EFFECT_READ_TIMEOUT_MS = 5000;
/** The most a whole check may add to one command. */
export const EFFECT_BUDGET_MS = 8000;
export const MAX_SETTLE_MS = 3000;

/** A childless element covering more than this share of the screen says nothing about a tap. */
const BLIND_SHARE = 0.25;

/**
 * `xenon:actionEffect`: `true`, `false` or `{ enabled, settleMs }` (null is absent). Anything else is refused, so a
 * typo never silently leaves the diagnostic off.
 */
export function parseActionEffect(
  value: unknown,
): { props: ActionEffectProps } | { error: string } {
  if (value === undefined || value === null) return { props: { ...ACTION_EFFECT_DEFAULTS } };
  if (typeof value === 'boolean') {
    return { props: { enabled: value, settleMs: ACTION_EFFECT_DEFAULTS.settleMs } };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { enabled, settleMs } = value as Record<string, unknown>;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return { error: 'xenon:actionEffect.enabled must be true or false' };
    }
    if (
      settleMs !== undefined &&
      !(
        typeof settleMs === 'number' &&
        Number.isInteger(settleMs) &&
        settleMs >= 0 &&
        settleMs <= MAX_SETTLE_MS
      )
    ) {
      return {
        error: `xenon:actionEffect.settleMs must be a whole number from 0 to ${MAX_SETTLE_MS}`,
      };
    }
    return {
      props: {
        enabled: enabled ?? true,
        settleMs: (settleMs as number | undefined) ?? ACTION_EFFECT_DEFAULTS.settleMs,
      },
    };
  }
  return { error: 'xenon:actionEffect must be true, false or { enabled, settleMs }' };
}

export interface CheckedAction {
  kind: 'click' | 'type' | 'clear' | 'actions' | 'back';
  elementId: string | null;
}

const ELEMENT_KIND: Record<string, CheckedAction['kind']> = {
  click: 'click',
  value: 'type',
  clear: 'clear',
};

/** The command, by method and the path below the session, when it is one the check covers. */
export function checkedAction(method: string, rest: string): CheckedAction | null {
  if (method.toUpperCase() !== 'POST') return null;
  if (rest === '/actions') return { kind: 'actions', elementId: null };
  if (rest === '/back') return { kind: 'back', elementId: null };
  const m = /^\/element\/([^/]+)\/(click|value|clear)$/.exec(rest);
  return m ? { kind: ELEMENT_KIND[m[2]], elementId: m[1] } : null;
}

// What the signature reads of each element. Attribute order in the source never matters because
// each is looked up by name; `value` is read here but only ever as hash input.
const SIGNATURE_ATTRS = [
  'resource-id',
  'name',
  'text',
  'content-desc',
  'label',
  'value',
  'enabled',
  'checked',
  'selected',
  'focused',
  'displayed',
  'visible',
];

const underStatusBar = (node: SourceNode) => {
  for (let n: SourceNode | null = node; n; n = n.parent) {
    if (n.tag === 'XCUIElementTypeStatusBar') return true;
  }
  return false;
};

/**
 * A SHA-256 of what a person could see change: per element in document order its type, identity,
 * text, state and rectangle. iOS status bar subtrees are left out (the clock changes with no
 * action). Null when the source is not a whole page, so a cut-off read can never look like "same".
 */
export function signatureOf(xml: string, platform: Platform): string | null {
  const nodes = parseSource(xml);
  if (!nodes) return null;
  const hash = createHash('sha256');
  let count = 0;
  for (const node of nodes) {
    if (platform === 'ios' && underStatusBar(node)) continue;
    const r = node.rect;
    hash.update(
      JSON.stringify([
        node.tag,
        ...SIGNATURE_ATTRS.map((a) => node.attrs[a] ?? ''),
        r ? [r.x, r.y, r.width, r.height] : null,
      ]),
    );
    hash.update('\n');
    count++;
  }
  return count ? hash.digest('hex') : null;
}

const depthOf = (node: SourceNode) => {
  let d = 0;
  for (let n = node.parent; n; n = n.parent) d++;
  return d;
};

const area = (r: { width: number; height: number }) => Math.max(0, r.width) * Math.max(0, r.height);

/**
 * Whether the page source cannot describe `point`: no element is there, or the deepest one is a
 * childless element over more than a quarter of the screen (a game or map canvas, a video
 * surface, a secure window all dump like that). The screen is the bounding rectangle of the
 * outermost elements that have one (Android's `hierarchy` root has none). A large childless
 * image reads blind too; that errs toward `unknown`, never toward a false `no_effect`.
 */
export function isBlindAt(nodes: SourceNode[], point: { x: number; y: number }): boolean {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const hasChild = new Set<SourceNode>();
  for (const n of nodes) {
    if (n.parent) hasChild.add(n.parent);
    let covered = false;
    for (let p = n.parent; p; p = p.parent) if (p.rect) covered = true;
    if (n.rect && !covered) {
      left = Math.min(left, n.rect.x);
      top = Math.min(top, n.rect.y);
      right = Math.max(right, n.rect.x + n.rect.width);
      bottom = Math.max(bottom, n.rect.y + n.rect.height);
    }
  }
  const screen = right > left && bottom > top ? (right - left) * (bottom - top) : 0;
  if (screen === 0) return true;

  let witness: SourceNode | null = null;
  let witnessDepth = -1;
  for (const n of nodes) {
    const r = n.rect;
    if (!r || r.width <= 0 || r.height <= 0) continue;
    if (point.x < r.x || point.y < r.y || point.x >= r.x + r.width || point.y >= r.y + r.height) {
      continue;
    }
    const d = depthOf(n);
    // Later in document order wins a tie: it is drawn on top.
    if (d >= witnessDepth) {
      witness = n;
      witnessDepth = d;
    }
  }
  if (!witness || !witness.rect) return true;
  return !hasChild.has(witness) && area(witness.rect) > screen * BLIND_SHARE;
}

type Point = { x: number; y: number };

/**
 * The places a W3C actions body presses down, in viewport coordinates. `unresolved` when it
 * cannot say where (a pointer-relative or element origin, a press with no move before it, a body
 * that is not JSON): the caller then keeps no `no_effect`.
 */
export function pointsOf(body: string | undefined): { points: Point[]; unresolved: boolean } {
  if (body === undefined || body === '') return { points: [], unresolved: false };
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { points: [], unresolved: true };
  }
  const sources = parsed?.actions;
  if (!Array.isArray(sources)) return { points: [], unresolved: false };
  const points: Point[] = [];
  let unresolved = false;
  for (const source of sources) {
    if (source?.type !== 'pointer' || !Array.isArray(source.actions)) continue;
    let at: Point | null = null;
    for (const action of source.actions) {
      if (action?.type === 'pointerMove') {
        const origin = action.origin ?? 'viewport';
        if (origin !== 'viewport' || !Number.isFinite(action.x) || !Number.isFinite(action.y)) {
          unresolved = true;
          at = null;
        } else {
          at = { x: action.x, y: action.y };
        }
      } else if (action?.type === 'pointerDown') {
        if (at) points.push({ ...at });
        else unresolved = true;
      }
    }
  }
  return { points, unresolved };
}

/** The text of a `/value` body: W3C `text`, or the JSON wire protocol's `value` array. */
export function sentTextOf(body: string | undefined): string | null {
  if (!body) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed?.text === 'string') return parsed.text;
  if (Array.isArray(parsed?.value) && parsed.value.every((v: unknown) => typeof v === 'string')) {
    return parsed.value.join('');
  }
  return null;
}

// WebDriver special keys (Enter, Tab, arrows...) live in this private-use block: the field shows
// no text for them, so the comparison would say nothing.
const SPECIAL_KEYS = /[\uE000-\uF8FF]/;

/** Whether the field's text contains what was sent. Neither string is kept. */
export function typedCheck(
  sent: string,
  field: string | null,
  node: SourceNode | null,
  platform: Platform,
): TypedCheck {
  const secret =
    !!node &&
    (platform === 'ios'
      ? node.tag === 'XCUIElementTypeSecureTextField'
      : node.attrs.password === 'true');
  if (secret || SPECIAL_KEYS.test(sent) || field === null) return 'unreadable';
  if (field.includes(sent)) return 'matched';
  // A field may case-fold, autocorrect-free format or mask what was typed ('(555) 123-4567'):
  // letters and digits alone, ignoring case, are compared before calling it a mismatch.
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const want = plain(sent);
  return want && plain(field).includes(want) ? 'matched' : 'mismatch';
}
