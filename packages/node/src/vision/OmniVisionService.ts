import Tesseract, { PSM } from 'tesseract.js';
import sharp from 'sharp';
import crypto from 'crypto';
import { createLogger } from '@xenon/core';
import type { AiService } from '@xenon/core';

const log = createLogger('OmniVision');

export interface OmniElement {
  id: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  confidence: number;
}

export interface OmniClickRequest {
  text: string;
  index?: number;
  takeANewScreenShot?: boolean;
}

export interface OmniClickResult {
  clicked: boolean;
  message: string;
  target?: {
    text: string;
    index: number;
    x: number;
    y: number;
    rect: { x: number; y: number; width: number; height: number };
    confidence: number;
  };
}

export interface UiLensItem {
  text: string;
  color: string | null;
  position: string;
  aligned: string;
  above: string | null;
  below: string | null;
  icon: string | null;
  icon_color: string | null;
  icon_category: string | null;
}

interface NormalizedWord {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  text: string;
  confidence: number;
}

const DEFAULT_CONTRAST = 1.2;
const UI_LENS_CACHE_TTL_MS = 10_000;

export interface OmniVisionServiceDeps {
  aiService?: AiService | null;
}

export class OmniVisionService {
  private sharedWorker: Tesseract.Worker | null = null;
  private workerBusy = false;
  private virtualElementStore = new Map<string, OmniElement>();
  private uiLensCache = new Map<string, { hash: string; createdAt: number; items: UiLensItem[] }>();
  private readonly aiService: AiService | null;

  constructor(deps: OmniVisionServiceDeps = {}) {
    this.aiService = deps.aiService ?? null;
  }

  private async getWorker(): Promise<Tesseract.Worker> {
    if (this.sharedWorker) return this.sharedWorker;
    log.info('Initializing OCR worker...');
    const worker = await Tesseract.createWorker('eng');
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    this.sharedWorker = worker;
    return this.sharedWorker;
  }

  private parseHocr(hocr: string): any[] {
    if (!hocr) return [];
    const words: any[] = [];
    const wordRegex =
      /<span[^>]*class=['"]ocrx?_word['"][^>]*title=['"]bbox (\d+) (\d+) (\d+) (\d+); x_wconf (\d+)['"]>([^<]+)<\/span>/g;
    let match;
    while ((match = wordRegex.exec(hocr)) !== null) {
      words.push({
        text: match[6].trim(),
        confidence: parseInt(match[5]),
        bbox: {
          x0: parseInt(match[1]),
          y0: parseInt(match[2]),
          x1: parseInt(match[3]),
          y1: parseInt(match[4]),
        },
      });
    }
    return words;
  }

  private parseTsv(tsv: string): any[] {
    if (!tsv) return [];
    const lines = tsv.split(/\r?\n/);
    const words: any[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split('\t');
      if (cols.length < 12) continue;
      const level = parseInt(cols[0]);
      const conf = parseFloat(cols[10]);
      const text = cols[11]?.trim();
      if (level === 5 && text && conf > 0) {
        words.push({
          text,
          confidence: conf,
          bbox: {
            x0: parseInt(cols[6]),
            y0: parseInt(cols[7]),
            x1: parseInt(cols[6]) + parseInt(cols[8]),
            y1: parseInt(cols[7]) + parseInt(cols[9]),
          },
        });
      }
    }
    return words;
  }

  private validateBuffer(buffer: Buffer, context: string): void {
    if (!buffer || buffer.length === 0) {
      throw new Error(`[OmniVision] ${context}: Input Buffer is empty.`);
    }
  }

  private async preprocessImage(buffer: Buffer): Promise<Buffer> {
    try {
      this.validateBuffer(buffer, 'Pre-processing');
      let img = sharp(buffer);
      img = img
        .greyscale()
        .linear(DEFAULT_CONTRAST, -(128 * DEFAULT_CONTRAST) + 128)
        .sharpen();
      return await img.toBuffer();
    } catch {
      return buffer;
    }
  }

  private async performOcr(buffer: Buffer): Promise<{ text: string; words: any[] }> {
    this.validateBuffer(buffer, 'OCR Engine');
    while (this.workerBusy) await new Promise((r) => setTimeout(r, 100));
    this.workerBusy = true;
    try {
      const processed = await this.preprocessImage(buffer);
      const worker = await this.getWorker();
      const result = await worker.recognize(processed, {}, {
        hocr: true,
        tsv: true,
        text: true,
      } as any);
      let words = this.parseHocr(result.data.hocr || '');
      if (words.length === 0) words = this.parseTsv(result.data.tsv || '');
      return { text: result.data.text || '', words };
    } finally {
      this.workerBusy = false;
    }
  }

  async analyzeScreen(driver: {
    sessionId: string;
    getScreenshot: () => Promise<string>;
  }): Promise<OmniElement[]> {
    const base64 = await driver.getScreenshot();
    const buffer = Buffer.from(base64, 'base64');
    const { words } = await this.performOcr(buffer);

    const elements: OmniElement[] = words
      .filter((w: any) => w.text && w.confidence > 30)
      .map((w: any) => {
        const id = crypto.randomUUID();
        const element: OmniElement = {
          id,
          text: w.text,
          rect: {
            x: w.bbox.x0,
            y: w.bbox.y0,
            width: w.bbox.x1 - w.bbox.x0,
            height: w.bbox.y1 - w.bbox.y0,
          },
          confidence: w.confidence,
        };
        this.virtualElementStore.set(id, element);
        return element;
      });

    return elements;
  }

  async findByText(
    driver: { sessionId: string; getScreenshot: () => Promise<string> },
    text: string,
  ): Promise<OmniElement[]> {
    const elements = await this.analyzeScreen(driver);
    const searchLower = text.toLowerCase();
    return elements.filter((e) => e.text?.toLowerCase().includes(searchLower));
  }

  async findByIcon(
    driver: { sessionId?: string; getScreenshot: () => Promise<string> },
    iconDescription: string,
  ): Promise<OmniElement | null> {
    if (!this.aiService || !this.aiService.isEnabled?.()) {
      log.debug(`findByIcon("${iconDescription}") skipped — AI service not configured`);
      return null;
    }
    try {
      const screenshot = await driver.getScreenshot();
      const coords = await this.aiService.visualFind(screenshot, iconDescription);
      if (!coords) return null;
      const el: OmniElement = {
        id: `omni_ai_${Date.now()}`,
        rect: { x: coords.x - 20, y: coords.y - 20, width: 40, height: 40 },
        confidence: 0.85,
      };
      this.virtualElementStore.set(el.id, el);
      return el;
    } catch (err: any) {
      log.warn(`findByIcon failed: ${err.message}`);
      return null;
    }
  }

  getVirtualElement(id: string): OmniElement | undefined {
    return this.virtualElementStore.get(id);
  }

  private normalizeWordBBox(word: any): NormalizedWord | null {
    const text = (word?.text || '').trim();
    if (!text) return null;
    const confRaw = word?.confidence;
    const confidence =
      typeof confRaw === 'number' ? confRaw : typeof confRaw === 'string' ? parseFloat(confRaw) : 0;
    const bbox = word?.bbox;
    if (!bbox || typeof bbox !== 'object') return null;
    const { x0, y0, x1, y1 } = bbox;
    if ([x0, y0, x1, y1].every((v) => typeof v === 'number' && isFinite(v))) {
      return { x0, y0, x1, y1, text, confidence };
    }
    return null;
  }

  private rgbToBasicColorName(r: number, g: number, b: number): string {
    const max = Math.max(r, g, b),
      min = Math.min(r, g, b),
      delta = max - min;
    const v = max / 255,
      s = max === 0 ? 0 : delta / max;
    if (s < 0.15) {
      if (v > 0.85) return 'white';
      if (v < 0.2) return 'black';
      return 'gray';
    }
    let h = 0;
    if (delta === 0) h = 0;
    else if (max === r) h = ((g - b) / delta) % 6;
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
    if (h < 345) return 'pink';
    return 'unknown';
  }

  private async sampleAverageColorName(
    image: sharp.Sharp,
    bbox: { x0: number; y0: number; x1: number; y1: number },
    imageW: number,
    imageH: number,
  ): Promise<string | null> {
    const left = Math.max(0, Math.min(imageW - 1, Math.floor(bbox.x0)));
    const top = Math.max(0, Math.min(imageH - 1, Math.floor(bbox.y0)));
    const right = Math.max(0, Math.min(imageW, Math.ceil(bbox.x1)));
    const bottom = Math.max(0, Math.min(imageH, Math.ceil(bbox.y1)));
    const width = Math.max(1, right - left);
    const height = Math.max(1, bottom - top);
    try {
      const raw = await image
        .clone()
        .extract({ left, top, width, height })
        .resize(8, 8, { fit: 'fill' })
        .raw()
        .toBuffer();
      const channels = raw.length === 8 * 8 * 4 ? 4 : 3;
      let r = 0,
        g = 0,
        b = 0;
      for (let i = 0; i < raw.length; i += channels) {
        r += raw[i];
        g += raw[i + 1];
        b += raw[i + 2];
      }
      const n = raw.length / channels;
      return this.rgbToBasicColorName(r / n, g / n, b / n);
    } catch {
      return null;
    }
  }

  async omniClickByText(driver: any, req: OmniClickRequest): Promise<OmniClickResult> {
    const text = (req.text || '').trim();
    const index = typeof req.index === 'number' ? req.index : 1;
    if (!text) return { clicked: false, message: 'Text is empty' };
    if (!Number.isFinite(index) || index < 1) {
      return { clicked: false, message: 'index must be >= 1' };
    }
    if (typeof driver?.performActions !== 'function') {
      return { clicked: false, message: 'Driver does not support performActions (W3C required)' };
    }
    const screenshot = await driver.getScreenshot();
    const buffer = Buffer.from(screenshot, 'base64');
    const { words } = await this.performOcr(buffer);
    const normalized = words
      .map((w: any) => this.normalizeWordBBox(w))
      .filter((w: any): w is NormalizedWord => w !== null);
    const matches = normalized
      .filter((w: NormalizedWord) => w.text.toLowerCase().includes(text.toLowerCase()))
      .sort(
        (a: NormalizedWord, b: NormalizedWord) =>
          (b.confidence || 0) - (a.confidence || 0) || a.y0 - b.y0 || a.x0 - b.x0,
      );
    if (matches.length === 0) {
      return { clicked: false, message: `No OCR match found for text "${text}"` };
    }
    const pick = matches[Math.min(index - 1, matches.length - 1)];
    const rect = {
      x: Math.max(0, Math.round(pick.x0)),
      y: Math.max(0, Math.round(pick.y0)),
      width: Math.max(1, Math.round(pick.x1 - pick.x0)),
      height: Math.max(1, Math.round(pick.y1 - pick.y0)),
    };
    const cx = Math.round(rect.x + rect.width / 2);
    const cy = Math.round(rect.y + rect.height / 2);
    await driver.performActions([
      {
        type: 'pointer',
        id: 'finger1',
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, x: cx, y: cy },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 120 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
    if (typeof driver.releaseActions === 'function') {
      await driver.releaseActions().catch(() => {});
    }
    return {
      clicked: true,
      message: `Clicked OCR match for "${text}"`,
      target: {
        text: pick.text,
        index,
        x: cx,
        y: cy,
        rect,
        confidence: Math.max(0, Math.min(1, (pick.confidence || 0) / 100)),
      },
    };
  }

  async omniClickByIcon(
    driver: any,
    req: { icon: string; takeANewScreenShot?: boolean },
  ): Promise<OmniClickResult> {
    const icon = (req.icon || '').trim();
    if (!icon) return { clicked: false, message: 'Icon description is empty' };
    if (typeof driver?.performActions !== 'function') {
      return { clicked: false, message: 'Driver does not support performActions' };
    }
    const element = await this.findByIcon(driver, icon);
    if (!element) {
      return { clicked: false, message: `No visual match found for icon "${icon}"` };
    }
    const cx = Math.round(element.rect.x + element.rect.width / 2);
    const cy = Math.round(element.rect.y + element.rect.height / 2);
    await driver.performActions([
      {
        type: 'pointer',
        id: 'finger1',
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, x: cx, y: cy },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 120 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
    return {
      clicked: true,
      message: `Clicked visual match for "${icon}"`,
      target: {
        text: icon,
        index: 1,
        x: cx,
        y: cy,
        rect: element.rect,
        confidence: element.confidence,
      },
    };
  }

  async exportUiLensMetadata(
    driver: any,
    options: { takeANewScreenShot?: boolean; maxItems?: number } = {},
  ): Promise<UiLensItem[]> {
    const maxItems = typeof options.maxItems === 'number' ? options.maxItems : 200;
    const screenshot = await driver.getScreenshot();
    const hash = crypto.createHash('sha1').update(screenshot).digest('hex');
    const cacheKey = String(driver?.sessionId || 'unknown');
    const cached = this.uiLensCache.get(cacheKey);
    if (cached && cached.hash === hash && Date.now() - cached.createdAt < UI_LENS_CACHE_TTL_MS) {
      return cached.items;
    }
    const buffer = Buffer.from(screenshot, 'base64');
    const baseImage = sharp(buffer);
    const meta = await baseImage.metadata();
    const imageW = meta.width ?? 0;
    const imageH = meta.height ?? 0;
    const { words } = await this.performOcr(buffer);
    const normalized = words
      .map((w: any) => this.normalizeWordBBox(w))
      .filter((w: any): w is NormalizedWord => w !== null);
    const sliced = normalized
      .sort((a: NormalizedWord, b: NormalizedWord) => (b.confidence || 0) - (a.confidence || 0))
      .slice(0, Math.max(1, Math.min(1000, maxItems)));
    const nodes = sliced.map((w: NormalizedWord) => ({
      ...w,
      cx: (w.x0 + w.x1) / 2,
      cy: (w.y0 + w.y1) / 2,
    }));
    const toPosition = (cx: number, cy: number): string => {
      const horiz = imageW
        ? cx < imageW / 3
          ? 'left'
          : cx < (2 * imageW) / 3
            ? 'center'
            : 'right'
        : 'center';
      const vert = imageH
        ? cy < imageH / 3
          ? 'top'
          : cy < (2 * imageH) / 3
            ? 'middle'
            : 'bottom'
        : 'middle';
      return `${vert} ${horiz}`;
    };
    const yTol = 10;
    const alignedRow = (cy: number): string =>
      nodes.filter((n) => Math.abs(n.cy - cy) <= yTol).length >= 2 ? 'aligned' : 'not aligned';
    const findNeighbor = (node: (typeof nodes)[number], dir: 'above' | 'below'): string | null => {
      const candidates = nodes
        .filter((n) => {
          if (dir === 'above' && n.cy >= node.cy) return false;
          if (dir === 'below' && n.cy <= node.cy) return false;
          const overlapX = Math.min(n.x1, node.x1) - Math.max(n.x0, node.x0);
          return overlapX > 0;
        })
        .sort((a, b) => Math.abs(a.cy - node.cy) - Math.abs(b.cy - node.cy));
      return candidates[0]?.text ?? null;
    };
    const items: UiLensItem[] = [];
    for (const n of nodes) {
      const color =
        imageW && imageH ? await this.sampleAverageColorName(baseImage, n, imageW, imageH) : null;
      items.push({
        text: n.text,
        color,
        position: toPosition(n.cx, n.cy),
        aligned: alignedRow(n.cy),
        above: findNeighbor(n, 'above'),
        below: findNeighbor(n, 'below'),
        icon: null,
        icon_color: null,
        icon_category: null,
      });
    }
    this.uiLensCache.set(cacheKey, { hash, createdAt: Date.now(), items });
    return items;
  }

  async cleanup(): Promise<void> {
    if (this.sharedWorker) {
      await this.sharedWorker.terminate();
      this.sharedWorker = null;
    }
    this.virtualElementStore.clear();
    this.uiLensCache.clear();
  }
}
