import { XMLParser } from 'fast-xml-parser';
import { createLogger } from '@xenon/core';
import type { DeviceResolver } from '../control/DeviceResolver';

const log = createLogger('Inspector');

export interface InspectorNode {
  name: string;
  type: string;
  text?: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  visible?: boolean;
  rect: { x: number; y: number; width: number; height: number };
  xpath: string;
  suggestedLocators: LocatorSuggestion[];
  suggestedActions: SuggestedAction[];
  children: InspectorNode[];
  attributes: Record<string, any>;
}

export interface LocatorSuggestion {
  strategy: string;
  value: string;
  unique: boolean;
  score: number;
}

export interface SuggestedAction {
  action: string;
  snippet: string;
  description: string;
}

export interface InspectorSnapshot {
  udid: string;
  platform: string;
  timestamp: string;
  screenshot: string;
  hierarchy: InspectorNode;
  metadata: {
    screenWidth: number;
    screenHeight: number;
  };
}

export class InspectorService {
  private parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseAttributeValue: true,
  });

  constructor(private resolver: DeviceResolver) {}

  async getSnapshot(udid: string): Promise<InspectorSnapshot> {
    log.info(`Generating snapshot for device: ${udid}`);

    const resolved = await this.resolver.resolve(udid);
    if (!resolved) throw new Error(`Device ${udid} not found`);

    const { device, manager } = resolved;
    if (!manager) throw new Error(`No manager for device ${udid}`);

    // Parallel capture
    const [screenshotBase64, xmlSource] = await Promise.all([
      manager.getScreenshot ? manager.getScreenshot(udid) : Promise.resolve(''),
      manager.getPageSource ? manager.getPageSource(udid) : Promise.resolve(''),
    ]);

    // Parse XML into hierarchy
    const hierarchy = this.parsePageSource(xmlSource || '', device.platform);

    return {
      udid,
      platform: device.platform,
      timestamp: new Date().toISOString(),
      screenshot: screenshotBase64,
      hierarchy,
      metadata: {
        screenWidth: device.screenWidth || 0,
        screenHeight: device.screenHeight || 0,
      },
    };
  }

  private parsePageSource(xml: string, platform: string): InspectorNode {
    if (!xml) {
      return this.emptyNode('root');
    }

    try {
      const parsed = this.parser.parse(xml);
      const rootKey = Object.keys(parsed).find((k) => k !== '?xml') || 'hierarchy';
      const rootObj = parsed[rootKey] || parsed;
      return this.xmlNodeToInspectorNode(rootKey, rootObj, platform, '');
    } catch (e: any) {
      log.warn(`Failed to parse page source: ${e.message}`);
      return this.emptyNode('root');
    }
  }

  private xmlNodeToInspectorNode(
    tagName: string,
    node: any,
    platform: string,
    parentXpath: string,
  ): InspectorNode {
    if (!node || typeof node !== 'object') {
      return this.emptyNode(tagName);
    }

    const xpath = `${parentXpath}/${tagName}`;
    const attrs: Record<string, any> = {};
    const children: InspectorNode[] = [];

    // Extract attributes and child elements
    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        attrs[key] = val;
      } else if (Array.isArray(val)) {
        val.forEach((child, i) => {
          children.push(this.xmlNodeToInspectorNode(`${key}[${i + 1}]`, child, platform, xpath));
        });
      } else if (typeof val === 'object' && val !== null) {
        children.push(this.xmlNodeToInspectorNode(key, val, platform, xpath));
      }
    }

    // Parse rect
    let rect = { x: 0, y: 0, width: 0, height: 0 };
    if (platform === 'android' && attrs.bounds) {
      rect = this.parseAndroidBounds(String(attrs.bounds));
    } else if (attrs.x !== undefined && attrs.y !== undefined) {
      rect = {
        x: Number(attrs.x) || 0,
        y: Number(attrs.y) || 0,
        width: Number(attrs.width) || 0,
        height: Number(attrs.height) || 0,
      };
    }

    // Generate locator suggestions + actions
    const suggestedLocators = this.generateLocatorSuggestions(tagName, attrs, platform);
    const type = attrs['class'] || attrs['type'] || tagName;
    const suggestedActions = this.generateActions(type, attrs);

    return {
      name: tagName,
      type,
      text: attrs.text || attrs.label || attrs.name || undefined,
      label: attrs['content-desc'] || attrs.label || undefined,
      value: attrs.value || undefined,
      enabled: attrs.enabled !== false,
      visible: attrs.visible !== false,
      rect,
      xpath,
      suggestedLocators,
      suggestedActions,
      children,
      attributes: attrs,
    };
  }

  /**
   * Suggests driver actions based on widget type. Heuristics mirror the
   * xenon reference plugin.
   */
  private generateActions(type: string, attrs: Record<string, any>): SuggestedAction[] {
    const actions: SuggestedAction[] = [];
    const t = String(type || '').toLowerCase();
    const clickable =
      t.includes('button') ||
      t.includes('imageview') ||
      t.includes('icon') ||
      attrs.clickable === 'true' ||
      attrs.clickable === true;
    if (clickable) {
      actions.push({
        action: 'click',
        snippet: 'await element.click();',
        description: 'Performs a single tap interaction',
      });
    }
    const inputish =
      t.includes('edit') || t.includes('textfield') || t.includes('input') || t.includes('search');
    if (inputish) {
      actions.push({
        action: 'sendKeys',
        snippet: 'await element.sendKeys("value");',
        description: 'Inputs text into the element',
      });
      actions.push({
        action: 'clear',
        snippet: 'await element.clear();',
        description: 'Clears the text content',
      });
    }
    return actions;
  }

  private parseAndroidBounds(bounds: string): {
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    const match = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!match) return { x: 0, y: 0, width: 0, height: 0 };
    const [, x1, y1, x2, y2] = match.map(Number);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  /**
   * Produces ranked locator strategies. Higher `score` = more stable/unique.
   * Mirrors xenon reference: accessibility-id > resource-id > platform-native
   * (predicate/class-chain/uiautomator) > xpath fallback.
   */
  private generateLocatorSuggestions(
    tagName: string,
    attrs: Record<string, any>,
    platform: string,
  ): LocatorSuggestion[] {
    const s: LocatorSuggestion[] = [];
    const tag = tagName.includes('.') ? (tagName.split('.').pop() as string) : tagName;
    const contentDesc = attrs['content-desc'] ?? attrs.contentDescription ?? attrs.accessibilityId;
    const iosName = attrs.name ?? attrs.label;
    const resId = attrs['resource-id'] ?? attrs.resourceId ?? attrs.identifier;
    const text = attrs.text ?? attrs.label;

    // 1. Accessibility ID — gold standard on both platforms.
    const accId = platform === 'android' ? contentDesc : iosName;
    if (accId) {
      s.push({ strategy: 'accessibility id', value: String(accId), unique: true, score: 100 });
    }

    // 2. Resource / ID
    if (resId) {
      s.push({ strategy: 'id', value: String(resId), unique: true, score: 95 });
    }

    // 3. Platform-native performance strategies.
    if (platform === 'ios') {
      if (attrs.name || attrs.label) {
        const lbl = attrs.label ?? attrs.name;
        s.push({
          strategy: '-ios predicate string',
          value: `type == "${attrs.type ?? tag}" AND label == "${lbl}"`,
          unique: true,
          score: 90,
        });
      }
      // Class chain — always available for an iOS element.
      const chainTail = attrs.name
        ? `name == "${attrs.name}"`
        : attrs.label
          ? `label == "${attrs.label}"`
          : '';
      if (chainTail) {
        s.push({
          strategy: '-ios class chain',
          value: `**/${attrs.type ?? tag}[\`${chainTail}\`]`,
          unique: true,
          score: 85,
        });
      }
    } else {
      if (resId) {
        s.push({
          strategy: '-android uiautomator',
          value: `new UiSelector().resourceId("${resId}")`,
          unique: true,
          score: 88,
        });
      }
      if (text) {
        s.push({
          strategy: '-android uiautomator',
          value: `new UiSelector().text("${text}")`,
          unique: false,
          score: 80,
        });
      }
    }

    // 4. XPath — always include at least one stable fallback.
    if (resId) {
      s.push({
        strategy: 'xpath',
        value: `//${tag}[@resource-id="${resId}"]`,
        unique: true,
        score: 70,
      });
    } else if (contentDesc) {
      s.push({
        strategy: 'xpath',
        value: `//${tag}[@content-desc="${contentDesc}"]`,
        unique: true,
        score: 65,
      });
    } else if (text) {
      s.push({
        strategy: 'xpath',
        value: `//${tag}[@text="${text}"]`,
        unique: false,
        score: 60,
      });
    }

    // De-dupe: a given strategy+value pair is worth listing once.
    const seen = new Set<string>();
    return s.filter((entry) => {
      const key = `${entry.strategy}|${entry.value}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private emptyNode(name: string): InspectorNode {
    return {
      name,
      type: name,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      xpath: `/${name}`,
      suggestedLocators: [],
      suggestedActions: [],
      children: [],
      attributes: {},
    };
  }
}
