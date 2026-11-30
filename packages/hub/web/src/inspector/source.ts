/**
 * The live inspector's pure half (docs/adr/0042): read an Appium page source into a tree, find the
 * element under a point, and suggest locators for an element. No I/O; the browser passes its own
 * DOMParser, tests pass xmldom's.
 */

export type Platform = 'android' | 'ios';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InspectorNode {
  /** Stable within one source: the path of child indexes from the root, such as `0.2.1`. */
  key: string;
  /** The element's tag: `android.widget.Button`, `XCUIElementTypeButton`. */
  type: string;
  attributes: Record<string, string>;
  /** In the driver's units (pixels on Android, points on iOS); null when the source has none. */
  rect: Rect | null;
  children: InspectorNode[];
  parent: InspectorNode | null;
  /** 1-based position among siblings of the same tag, for an absolute XPath. */
  index: number;
}

interface XmlElement {
  nodeType: number;
  tagName: string;
  attributes: { length: number; item(i: number): { name: string; value: string } | null };
  childNodes: { length: number; item(i: number): any };
}

export interface XmlParser {
  parseFromString(xml: string, type: string): { documentElement: XmlElement | null };
}

const ANDROID_BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

/** An element's rect: Android's `bounds="[x1,y1][x2,y2]"`, iOS's x, y, width and height. */
export function rectOf(attributes: Record<string, string>): Rect | null {
  const bounds = attributes.bounds && ANDROID_BOUNDS.exec(attributes.bounds);
  if (bounds) {
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((k) => Number(attributes[k]));
  return [x, y, width, height].every((v) => Number.isFinite(v)) && attributes.width !== undefined
    ? { x, y, width, height }
    : null;
}

/** An element's type: its tag, or its class under uiautomator's generic `node` tag. */
function typeOfElement(el: XmlElement): string {
  if (el.tagName !== 'node') return el.tagName;
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes.item(i);
    if (a?.name === 'class' && a.value) return a.value;
  }
  return el.tagName;
}

/** The page source as a tree, or null when it is not XML. */
export function parseSource(xml: string, parser: XmlParser): InspectorNode | null {
  let root: XmlElement | null = null;
  try {
    root = parser.parseFromString(xml, 'text/xml').documentElement;
  } catch {
    return null;
  }
  if (!root || root.tagName === 'parsererror') return null;
  const walk = (el: XmlElement, key: string, parent: InspectorNode | null, index: number) => {
    const attributes: Record<string, string> = {};
    for (let i = 0; i < el.attributes.length; i++) {
      const a = el.attributes.item(i);
      if (a) attributes[a.name] = a.value;
    }
    // Android's uiautomator2 names elements by their class attribute under a generic tag.
    const type = el.tagName === 'node' && attributes.class ? attributes.class : el.tagName;
    const node: InspectorNode = {
      key,
      type,
      attributes,
      rect: rectOf(attributes),
      children: [],
      parent,
      index,
    };
    const seen = new Map<string, number>();
    let n = 0;
    for (let i = 0; i < el.childNodes.length; i++) {
      const child = el.childNodes.item(i);
      if (child?.nodeType !== 1) continue;
      // Positions count siblings of the same type, as an XPath by type does.
      const tag = typeOfElement(child as XmlElement);
      const at = (seen.get(tag) ?? 0) + 1;
      seen.set(tag, at);
      node.children.push(walk(child, `${key}.${n++}`, node, at));
    }
    return node;
  };
  return walk(root, '0', null, 1);
}

/** Every node, depth first (the root first). */
export function flatten(root: InspectorNode): InspectorNode[] {
  const out: InspectorNode[] = [];
  const visit = (n: InspectorNode) => {
    out.push(n);
    n.children.forEach(visit);
  };
  visit(root);
  return out;
}

const contains = (r: Rect, x: number, y: number) =>
  x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

/**
 * The element under a point, as Appium Inspector picks it: the smallest visible one that contains
 * the point, the deepest on a tie. Null when nothing has a rect there.
 */
export function nodeAt(root: InspectorNode, x: number, y: number): InspectorNode | null {
  let best: InspectorNode | null = null;
  let bestArea = Infinity;
  let bestDepth = -1;
  for (const node of flatten(root)) {
    const r = node.rect;
    if (!r || r.width <= 0 || r.height <= 0 || !contains(r, x, y)) continue;
    if (node.attributes.visible === 'false' || node.attributes.displayed === 'false') continue;
    const area = r.width * r.height;
    const depth = node.key.split('.').length;
    if (area < bestArea || (area === bestArea && depth > bestDepth)) {
      best = node;
      bestArea = area;
      bestDepth = depth;
    }
  }
  // An anonymous wrapper (an iOS icon's inner Other) gives way to an ancestor of about its size
  // that can be named, so a click gives locators better than an absolute path.
  for (let up = best?.parent ?? null; best && !identified(best) && up; up = up.parent) {
    const r = up.rect;
    if (!r || r.width * r.height > bestArea * 2) break;
    if (identified(up)) return up;
  }
  return best;
}

/** Whether a node has an attribute a locator can name it by. */
function identified(n: InspectorNode): boolean {
  const a = n.attributes;
  return !!(a['resource-id'] || a['content-desc'] || a.text || a.name || a.label);
}

/** The node with this key, or null. */
export function findByKey(root: InspectorNode, key: string): InspectorNode | null {
  return flatten(root).find((n) => n.key === key) ?? null;
}

/** An XPath string literal for any value, quotes included. */
export function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `concat(${value
    .split("'")
    .map((part) => `'${part}'`)
    .join(`, "'", `)})`;
}

/** The node's path from the root by tag and position: `/hierarchy/android.widget.FrameLayout[1]/...`. */
export function absoluteXpath(node: InspectorNode): string {
  const parts: string[] = [];
  for (let n: InspectorNode | null = node; n; n = n.parent) {
    // XCUITest wraps its source in AppiumAUT, which WebDriverAgent's XPath does not see.
    if (!n.parent && n.type === 'AppiumAUT') break;
    // The root has no siblings, and uiautomator2's root tag is `hierarchy`.
    const tag = n.parent ? (n.attributes.class ?? n.type) : n.type;
    parts.unshift(n.parent ? `${tag}[${n.index}]` : tag);
  }
  return `/${parts.join('/')}`;
}

export interface Locator {
  /** The WebDriver `using`. */
  strategy: string;
  selector: string;
  /** What the dashboard calls it. */
  label: string;
}

const quoted = (value: string) => JSON.stringify(value);

/** iOS predicate strings take double-quoted values with backslash escapes. */
const predicateValue = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The locators worth trying for a node, the most robust first. Each is checked live before the
 * dashboard calls it unique.
 */
export function suggestLocators(node: InspectorNode, platform: Platform): Locator[] {
  const a = node.attributes;
  const out: Locator[] = [];
  const add = (strategy: string, selector: string, label: string) => {
    if (selector && !out.some((l) => l.strategy === strategy && l.selector === selector)) {
      out.push({ strategy, selector, label });
    }
  };
  if (platform === 'android') {
    if (a['content-desc']) add('accessibility id', a['content-desc'], 'Accessibility id');
    if (a['resource-id']) add('id', a['resource-id'], 'Id');
    if (a.text) {
      add(
        '-android uiautomator',
        `new UiSelector().text(${quoted(a.text)})`,
        'UiAutomator by text',
      );
    }
    const tag = a.class ?? node.type;
    if (a['resource-id']) {
      add('xpath', `//${tag}[@resource-id=${xpathLiteral(a['resource-id'])}]`, 'XPath');
    } else if (a['content-desc']) {
      add('xpath', `//${tag}[@content-desc=${xpathLiteral(a['content-desc'])}]`, 'XPath');
    } else if (a.text) {
      add('xpath', `//${tag}[@text=${xpathLiteral(a.text)}]`, 'XPath');
    }
  } else {
    if (a.name) add('accessibility id', a.name, 'Accessibility id');
    const conditions = [
      `type == ${predicateValue(node.type)}`,
      ...(a.name ? [`name == ${predicateValue(a.name)}`] : []),
      ...(!a.name && a.label ? [`label == ${predicateValue(a.label)}`] : []),
    ];
    if (conditions.length > 1) {
      add('-ios predicate string', conditions.join(' AND '), 'Predicate string');
    }
    if (a.name) add('xpath', `//${node.type}[@name=${xpathLiteral(a.name)}]`, 'XPath');
    else if (a.label) add('xpath', `//${node.type}[@label=${xpathLiteral(a.label)}]`, 'XPath');
  }
  add('xpath', absoluteXpath(node), 'Absolute XPath');
  return out;
}

/** A locator as the Java expression that finds its element: `driver.findElement(AppiumBy...)`. */
export function findExpression(locator: Locator): string {
  const s = quoted(locator.selector);
  const appiumBy: Record<string, string> = {
    'accessibility id': 'accessibilityId',
    id: 'id',
    name: 'name',
    'class name': 'className',
    xpath: 'xpath',
    '-android uiautomator': 'androidUIAutomator',
    '-ios predicate string': 'iOSNsPredicateString',
    '-ios class chain': 'iOSClassChain',
  };
  const by = appiumBy[locator.strategy];
  if (by) return `driver.findElement(AppiumBy.${by}(${s}))`;
  if (locator.strategy === 'css selector') return `driver.findElement(By.cssSelector(${s}))`;
  // java-client has no By for other strategies: a comment, not code that would not compile. A
  // recorder step appends to it, which stays inside the comment.
  return `// java-client has no By for ${quoted(locator.strategy)}: ${s}`;
}

const PYTHON_BY: Record<string, string> = {
  'accessibility id': 'ACCESSIBILITY_ID',
  id: 'ID',
  name: 'NAME',
  'class name': 'CLASS_NAME',
  xpath: 'XPATH',
  '-android uiautomator': 'ANDROID_UIAUTOMATOR',
  '-ios predicate string': 'IOS_PREDICATE',
  '-ios class chain': 'IOS_CLASS_CHAIN',
};

export type CodeLanguage = 'java' | 'python' | 'javascript';

/** Each client language as the dashboard names it. */
export const CODE_LANGUAGES: [CodeLanguage, string][] = [
  ['java', 'Java'],
  ['python', 'Python'],
  ['javascript', 'WebdriverIO'],
];

/** A stored language choice, or Java for anything else. */
export function codeLanguageOf(value: unknown): CodeLanguage {
  return CODE_LANGUAGES.some(([l]) => l === value) ? (value as CodeLanguage) : 'java';
}

/** A locator as the Python expression that finds its element (Appium-Python-Client). */
export function pythonFindExpression(locator: Locator): string {
  const by = PYTHON_BY[locator.strategy];
  const using = by ? `AppiumBy.${by}` : quoted(locator.strategy);
  return `driver.find_element(${using}, ${quoted(locator.selector)})`;
}

/** WebdriverIO's selector prefix for a strategy, where it has one. */
const WDIO_PREFIX: Record<string, string> = {
  'accessibility id': '~',
  '-android uiautomator': 'android=',
  '-ios predicate string': '-ios predicate string:',
  '-ios class chain': '-ios class chain:',
  xpath: '',
  id: 'id=',
};

/** A quoted `$` selector for WebdriverIO, or null when the strategy has no prefix there. */
export function wdioSelector(locator: Locator): string | null {
  const p = WDIO_PREFIX[locator.strategy];
  return p === undefined ? null : quoted(p + locator.selector);
}

/**
 * A locator as the WebdriverIO expression of its element, to act on: a `$` selector, or for a
 * strategy with no prefix the protocol find's reference, which `$` takes as an element.
 */
export function wdioElementExpression(locator: Locator): string {
  const sel = wdioSelector(locator);
  if (sel) return `driver.$(${sel})`;
  return `driver.$(await driver.findElement(${quoted(locator.strategy)}, ${quoted(locator.selector)}))`;
}

/**
 * A find for `locator` in an Appium client: Java (java-client), Python (Appium-Python-Client) or
 * JavaScript (WebdriverIO). A strategy a client has no constant for is passed by its protocol name.
 */
export function locatorCode(locator: Locator, language: CodeLanguage): string {
  if (language === 'java') return `${findExpression(locator)};`;
  if (language === 'python') return pythonFindExpression(locator);
  // WebdriverIO: a `$` selector, which returns an element to act on, where it has a prefix for
  // the strategy; otherwise the protocol command, which returns only a reference.
  const sel = wdioSelector(locator);
  if (sel) return `await driver.$(${sel});`;
  return `await driver.findElement(${quoted(locator.strategy)}, ${quoted(locator.selector)}); // a reference, not an element`;
}

/** A locator as a line of Java for the Appium client. */
export function javaFor(locator: Locator): string {
  return `${findExpression(locator)};`;
}

/** A node's one-line name in the tree: its short type and the first identifying attribute. */
export function labelOf(node: InspectorNode): { type: string; detail: string | null } {
  const a = node.attributes;
  const type = node.type.replace(/^XCUIElementType/, '').replace(/^.*\./, '');
  const detail =
    a['content-desc'] ||
    a['resource-id']?.replace(/^.*:id\//, '') ||
    a.text ||
    a.name ||
    a.label ||
    null;
  return { type, detail };
}

/**
 * A rect in the driver's units as a box over the screen as shown: scaled by the shown size over
 * the device's window size.
 */
export function toScreen(
  rect: Rect,
  window: { width: number; height: number },
  shown: { width: number; height: number },
): Rect {
  const sx = shown.width / window.width;
  const sy = shown.height / window.height;
  return { x: rect.x * sx, y: rect.y * sy, width: rect.width * sx, height: rect.height * sy };
}
