import Tesseract, { PSM } from 'tesseract.js';
import sharp from 'sharp';
import crypto from 'crypto';
import { createLogger } from '@xenon/core';

const log = createLogger('OmniVision');

export interface OmniElement {
  id: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  confidence: number;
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

const DEFAULT_CONTRAST = 1.2;

export class OmniVisionService {
  private sharedWorker: Tesseract.Worker | null = null;
  private workerBusy = false;
  private virtualElementStore = new Map<string, OmniElement>();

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
      const result = await worker.recognize(
        processed,
        {},
        { hocr: true, tsv: true, text: true } as any,
      );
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
    _driver: { sessionId: string; getScreenshot: () => Promise<string> },
    iconDescription: string,
  ): Promise<OmniElement | null> {
    log.debug(`Icon search requested: "${iconDescription}" (requires AI integration)`);
    return null;
  }

  async cleanup(): Promise<void> {
    if (this.sharedWorker) {
      await this.sharedWorker.terminate();
      this.sharedWorker = null;
    }
    this.virtualElementStore.clear();
  }
}
