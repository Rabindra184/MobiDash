/**
 * The pure half of self-healing (docs/adr/0031): read an Appium page source, describe an element
 * as a fingerprint, score the page's elements against a fingerprint, and write XPaths that select
 * one element and nothing else. No I/O: everything here is a function of its arguments.
 *
 * Scoring follows the plugin's Fuzzy XML tier (Dice similarity over identity attributes, a type
 * check and a position term), made stricter: a winner needs an identity attribute that matches
 * well, a total score of at least 0.6 and a clear lead, so position and type alone never heal.
 */
// Loaded without its type declarations: they pull in the browser's DOM library, which changes
// how the whole program reads `fetch` and `Buffer`.
const { DOMParser } = require('@xmldom/xmldom') as { DOMParser: new (options?: any) => any };

export type Platform = 'android' | 'ios';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceNode {
  tag: string;
  attrs: Record<string, string>;
  rect: Rect | null;
  parent: SourceNode | null;
  /** 1-based position among the parent's children of the same tag, as XPath counts. */
  index: number;
}

export interface Fingerprint {
  /** The element's type: an Android class or an XCUIElementType. */
  nodeName: string;
  /** Identity attributes, and the rounded rect as `x`, `y`, `width`, `height`. */
  attributes: Record<string, string | number>;
}

/** The attributes that say which element this is, per platform family. Never `value`. */
export const IDENTITY: Record<Platform, string[]> = {
  android: ['resource-id', 'content-desc', 'text', 'hint'],
  ios: ['name', 'label'],
};

const WEIGHTS: Record<string, number> = {
  'content-desc': 2,
  'resource-id': 1.5,
  name: 1.5,
  label: 1.5,
  text: 0.5,
  hint: 0.4,
};
const TYPE_WEIGHT = 1;
const POSITION_WEIGHT = 2;

/** A winner's score must reach this. */
export const MIN_SCORE = 0.6;
/** And one identity attribute must match at least this well. */
export const MIN_ANCHOR = 0.8;
/** And it must lead the next element by this much. */
export const MIN_LEAD = 0.05;

const MAX_TEXT = 100;
const GENERIC_TYPES = new Set(['', 'unknown', 'xcuielementtypeany', 'xcuielementtypeother']);

/**
 * Fields people type into: their text is what was typed, so it is never learnt. Android names
 * end in `EditText` or are the autocomplete and search widgets; iOS types are matched exactly,
 * since Android's plain `TextView` (a label) also ends in `TextView`.
 */
const EDITABLE =
  /EditText|AutoCompleteTextView|SearchView|SearchAutoComplete|^XCUIElementType(TextField|SecureTextField|TextView|SearchField)$/;

export const platformOf = (value: string | null | undefined): Platform | null => {
  const p = (value ?? '').toLowerCase();
  if (p === 'android') return 'android';
  if (p === 'ios' || p === 'tvos') return 'ios';
  return null;
};

function rectOf(attrs: Record<string, string>): Rect | null {
  const bounds = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(attrs.bounds ?? '');
  if (bounds) {
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((k) => Number(attrs[k]));
  return [x, y, width, height].every((n) => Number.isFinite(n)) && attrs.x !== undefined
    ? { x, y, width, height }
    : null;
}

/** Every element of a page source in document order; null when it is not XML. */
export function parseSource(xml: string): SourceNode[] | null {
  if (typeof xml !== 'string' || !xml.trimStart().startsWith('<')) return null;
  let doc: any;
  try {
    // xmldom reports malformed input through the handler; a source with errors is not used.
    let broken = false;
    doc = new DOMParser({
      errorHandler: {
        warning: () => undefined,
        error: () => (broken = true),
        fatalError: () => (broken = true),
      },
    }).parseFromString(xml, 'text/xml');
    if (broken) return null;
  } catch {
    return null;
  }
  const out: SourceNode[] = [];
  const walk = (el: any, parent: SourceNode | null) => {
    const counts = new Map<string, number>();
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const attrs: Record<string, string> = {};
      for (let i = 0; i < child.attributes.length; i++) {
        attrs[child.attributes[i].name] = child.attributes[i].value;
      }
      const index = (counts.get(child.nodeName) ?? 0) + 1;
      counts.set(child.nodeName, index);
      const node: SourceNode = { tag: child.nodeName, attrs, rect: rectOf(attrs), parent, index };
      out.push(node);
      walk(child, node);
    }
  };
  walk(doc, null);
  return out.length ? out : null;
}

/** Whether an element is a field people type into: its text is what they typed. */
export const editable = (tag: string) => EDITABLE.test(tag);

/**
 * What to remember of an element: its identity attributes (no text of an editable field, no
 * `value`, no blank or `"null"`) and its rect. Null when nothing identifies it.
 */
export function fingerprintOf(node: SourceNode, platform: Platform): Fingerprint | null {
  const attributes: Record<string, string | number> = {};
  for (const name of IDENTITY[platform]) {
    const value = (node.attrs[name] ?? '').trim();
    if (!value || value === 'null') continue;
    if ((name === 'text' || name === 'hint') && editable(node.tag)) continue;
    if (value.length > MAX_TEXT) continue;
    attributes[name] = value;
  }
  if (Object.keys(attributes).length === 0) return null;
  if (node.rect) {
    for (const key of ['x', 'y', 'width', 'height'] as const)
      attributes[key] = Math.round(node.rect[key]);
  }
  return { nodeName: node.tag, attributes };
}

function bigrams(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const pair = text.slice(i, i + 2);
    out.set(pair, (out.get(pair) ?? 0) + 1);
  }
  return out;
}

/** Dice similarity of two strings, case-insensitive; one containing the other scores at least 0.7. */
export function similarity(a: string, b: string): number {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return 0;
  if (x === y) return 1;
  let score = 0;
  if (x.length >= 2 && y.length >= 2) {
    const bx = bigrams(x);
    const by = bigrams(y);
    let shared = 0;
    for (const [pair, n] of bx) shared += Math.min(n, by.get(pair) ?? 0);
    score = (2 * shared) / (x.length - 1 + (y.length - 1));
  }
  if (x.includes(y) || y.includes(x)) score = Math.max(score, 0.7);
  return score;
}

/** `com.app:id/login_button` and `login_button` are the same name. */
const shortId = (id: string) => id.replace(/^.*:id\//, '');

function attributeSimilarity(name: string, wanted: string, actual: string | undefined): number {
  if (!actual) return 0;
  const direct = similarity(wanted, actual);
  return name === 'resource-id'
    ? Math.max(direct, similarity(shortId(wanted), shortId(actual)))
    : direct;
}

function positionScore(fp: Fingerprint, rect: Rect | null): number | null {
  const x = fp.attributes.x;
  const y = fp.attributes.y;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (!rect) return 0;
  const d = Math.hypot(rect.x - x, rect.y - y);
  return d < 5 ? 1 : d < 20 ? 0.85 : d < 50 ? 0.5 : d < 100 ? 0.2 : 0;
}

export interface Scored {
  node: SourceNode;
  score: number;
  /** The best similarity of any one identity attribute. */
  anchor: number;
}

/** Every element of the page that could be the fingerprint's, best first. */
export function scoreNodes(nodes: SourceNode[], fp: Fingerprint, platform: Platform): Scored[] {
  const typed = !GENERIC_TYPES.has(fp.nodeName.toLowerCase());
  const out: Scored[] = [];
  for (const node of nodes) {
    if (typed && node.tag !== fp.nodeName) continue;
    let num = typed ? TYPE_WEIGHT : 0;
    let den = typed ? TYPE_WEIGHT : 0;
    let anchor = 0;
    for (const name of IDENTITY[platform]) {
      const wanted = fp.attributes[name];
      if (typeof wanted !== 'string' || !wanted) continue;
      const weight = WEIGHTS[name] ?? 1;
      const s = attributeSimilarity(name, wanted, node.attrs[name]);
      num += weight * s;
      den += weight;
      anchor = Math.max(anchor, s);
    }
    const position = positionScore(fp, node.rect);
    if (position !== null) {
      num += POSITION_WEIGHT * position;
      den += POSITION_WEIGHT;
    }
    if (den === 0 || anchor === 0) continue;
    out.push({ node, score: num / den, anchor });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The element to heal to, or null when no element is clearly the fingerprint's. */
export function pickWinner(scored: Scored[]): Scored | null {
  const [best, next] = scored;
  if (!best || best.score < MIN_SCORE || best.anchor < MIN_ANCHOR) return null;
  if (next && best.score - next.score < MIN_LEAD) return null;
  return best;
}

/** An XPath string literal for any text, quotes included. */
export function xpathLiteral(value: string): string {
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return `concat(${value
    .split('"')
    .map((part) => `"${part}"`)
    .join(`, '"', `)})`;
}

interface Simple {
  tag: string | null;
  preds: [string, string][];
}

const render = ({ tag, preds }: Simple) =>
  `//${tag ?? '*'}[${preds.map(([n, v]) => `@${n}=${xpathLiteral(v)}`).join(' and ')}]`;

const selects = (node: SourceNode, { tag, preds }: Simple) =>
  (tag === null || node.tag === tag) && preds.every(([n, v]) => node.attrs[n] === v);

/** The absolute path of a node, `/hierarchy/android.widget.FrameLayout[1]/...`. */
export function absolutePath(node: SourceNode): string {
  const steps: string[] = [];
  for (let n: SourceNode | null = node; n; n = n.parent) steps.unshift(`${n.tag}[${n.index}]`);
  return `/${steps.join('/')}`;
}

/**
 * XPaths that select exactly this node in this page, most readable first: an attribute that is
 * unique on the page, then two together, then the absolute path. Values are escaped.
 */
export function candidateXpaths(
  node: SourceNode,
  nodes: SourceNode[],
  platform: Platform,
): string[] {
  const names =
    platform === 'android' ? ['resource-id', 'content-desc', 'text'] : ['name', 'label'];
  const present = names.filter((n) => {
    const v = node.attrs[n];
    return v && v !== 'null' && v.length <= 80 && !(n === 'text' && editable(node.tag));
  });
  const shapes: Simple[] = [];
  for (const n of present) shapes.push({ tag: node.tag, preds: [[n, node.attrs[n]]] });
  for (const n of present) shapes.push({ tag: null, preds: [[n, node.attrs[n]]] });
  for (let i = 0; i < present.length; i++)
    for (let j = i + 1; j < present.length; j++)
      shapes.push({
        tag: node.tag,
        preds: [
          [present[i], node.attrs[present[i]]],
          [present[j], node.attrs[present[j]]],
        ],
      });
  const out: string[] = [];
  for (const shape of shapes) {
    if (nodes.filter((n) => selects(n, shape)).length === 1) out.push(render(shape));
  }
  out.push(absolutePath(node));
  return [...new Set(out)];
}

/** The node of this page that a found element is: the one with its exact rect (and type). */
export function nodeAt(nodes: SourceNode[], rect: Rect, type?: string | null): SourceNode | null {
  const same = (r: Rect | null) =>
    !!r &&
    Math.abs(r.x - rect.x) <= 1 &&
    Math.abs(r.y - rect.y) <= 1 &&
    Math.abs(r.width - rect.width) <= 1 &&
    Math.abs(r.height - rect.height) <= 1;
  let found = nodes.filter((n) => same(n.rect));
  if (found.length > 1 && type) found = found.filter((n) => n.tag === type);
  // Nested containers can share a rect: with no way to tell them apart, learn nothing.
  return found.length === 1 ? found[0] : null;
}

/**
 * The node an OCR or AI box (in driver units) is on, when one plainly is: the smallest node that
 * holds the box's centre and has an identity attribute (so an XPath can name it). A canvas, a
 * game view or the page itself also holds it, and a click on those lands at their centre, so a
 * node bigger than a fifth of the page is never taken. A wide button with short words on it is.
 */
export function nodeForBox(nodes: SourceNode[], box: Rect, platform: Platform): SourceNode | null {
  const page = nodes.reduce((max, n) => Math.max(max, area(n.rect)), 0);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  let best: SourceNode | null = null;
  for (const n of nodes) {
    const r = n.rect;
    if (!r || r.width <= 0 || r.height <= 0) continue;
    if (cx < r.x || cy < r.y || cx > r.x + r.width || cy > r.y + r.height) continue;
    const a = area(r);
    if (page > 0 && a > page / 5) continue;
    if (!fingerprintOf(n, platform)) continue;
    if (!best || a < area(best.rect)) best = n;
  }
  return best;
}

const area = (r: Rect | null) => (r ? Math.max(0, r.width) * Math.max(0, r.height) : 0);

/**
 * The attributes of a page source that may go to an AI provider (docs/adr/0047): what an element
 * is, where, and how it is labelled. An allow-list, so an attribute nobody thought of stays home.
 * Never `value`; a field people type into (or a password) keeps only its type, id and rect.
 */
const LLM_ATTRIBUTES: Record<Platform, string[]> = {
  android: [
    'class',
    'resource-id',
    'content-desc',
    'text',
    'hint',
    'bounds',
    'clickable',
    'enabled',
    'checkable',
    'checked',
    'selected',
    'scrollable',
    'displayed',
  ],
  ios: ['type', 'name', 'label', 'x', 'y', 'width', 'height', 'enabled', 'visible', 'accessible'],
};
/** All a field people type into keeps: its type, its Android id and its rect. */
const SECRET_FIELD_ATTRIBUTES = new Set([
  'class',
  'resource-id',
  'bounds',
  'x',
  'y',
  'width',
  'height',
]);
/** At most this much of a page source is sent; the rest is cut at an element's end. */
export const LLM_SOURCE_MAX = 60_000;

const escapeXml = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * A page source rebuilt from the allow-list above, for the LLM tier. Null when it is not XML.
 * Text nodes are dropped (Appium puts nothing there); a source over `max` characters is cut at
 * the end of an element and says so.
 */
export function redactedSource(
  xml: string,
  platform: Platform,
  max = LLM_SOURCE_MAX,
): string | null {
  if (typeof xml !== 'string' || !xml.trimStart().startsWith('<')) return null;
  let doc: any;
  try {
    let broken = false;
    doc = new DOMParser({
      errorHandler: {
        warning: () => undefined,
        error: () => (broken = true),
        fatalError: () => (broken = true),
      },
    }).parseFromString(xml, 'text/xml');
    if (broken) return null;
  } catch {
    return null;
  }
  const allowed = LLM_ATTRIBUTES[platform];
  const out: string[] = [];
  const walk = (el: any, depth: number) => {
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== 1) continue;
      const tag = String(child.nodeName);
      const secret =
        editable(tag) || child.getAttribute?.('password') === 'true' || /Secure/.test(tag);
      const attrs: string[] = [];
      for (const name of allowed) {
        if (!child.hasAttribute?.(name)) continue;
        // A field people type into: what it is and where, never what it says or is called.
        if (secret && !SECRET_FIELD_ATTRIBUTES.has(name)) continue;
        attrs.push(`${name}="${escapeXml(String(child.getAttribute(name)).slice(0, 200))}"`);
      }
      const open = `${'  '.repeat(Math.min(depth, 20))}<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}`;
      const hasChildren = Array.from({ length: child.childNodes?.length ?? 0 }).some(
        (_, i) => child.childNodes[i].nodeType === 1,
      );
      if (!hasChildren) {
        out.push(`${open}/>`);
        continue;
      }
      out.push(`${open}>`);
      walk(child, depth + 1);
      out.push(`${'  '.repeat(Math.min(depth, 20))}</${tag}>`);
    }
  };
  walk(doc, 0);
  let text = out.join('\n');
  if (text.length > max) {
    const cut = text.lastIndexOf('>', max);
    text = `${text.slice(0, cut + 1)}\n<!-- the rest of the page was cut -->`;
  }
  return text || null;
}
