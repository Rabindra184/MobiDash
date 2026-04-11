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

    // Generate locator suggestions
    const suggestedLocators = this.generateLocatorSuggestions(tagName, attrs, platform);

    return {
      name: tagName,
      type: attrs['class'] || attrs['type'] || tagName,
      text: attrs.text || attrs.label || attrs.name || undefined,
      label: attrs['content-desc'] || attrs.label || undefined,
      value: attrs.value || undefined,
      enabled: attrs.enabled !== false,
      visible: attrs.visible !== false,
      rect,
      xpath,
      suggestedLocators,
      suggestedActions: [],
      children,
      attributes: attrs,
    };
  }

  private parseAndroidBounds(bounds: string): { x: number; y: number; width: number; height: number } {
    const match = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!match) return { x: 0, y: 0, width: 0, height: 0 };
    const [, x1, y1, x2, y2] = match.map(Number);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  private generateLocatorSuggestions(
    tagName: string,
    attrs: Record<string, any>,
    platform: string,
  ): LocatorSuggestion[] {
    const suggestions: LocatorSuggestion[] = [];

    if (platform === 'android') {
      if (attrs['resource-id']) {
        suggestions.push({
          strategy: 'id',
          value: attrs['resource-id'],
          unique: true,
          score: 90,
        });
      }
      if (attrs['content-desc']) {
        suggestions.push({
          strategy: 'accessibility id',
          value: attrs['content-desc'],
          unique: true,
          score: 85,
        });
      }
      if (attrs.text) {
        suggestions.push({
          strategy: '-android uiautomator',
          value: `new UiSelector().text("${attrs.text}")`,
          unique: false,
          score: 70,
        });
      }
    } else {
      // iOS
      if (attrs.name) {
        suggestions.push({
          strategy: 'accessibility id',
          value: attrs.name,
          unique: true,
          score: 90,
        });
      }
      if (attrs.label) {
        suggestions.push({
          strategy: '-ios predicate string',
          value: `label == "${attrs.label}"`,
          unique: false,
          score: 75,
        });
      }
    }

    return suggestions;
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
