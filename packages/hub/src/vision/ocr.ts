/**
 * Local OCR for the vision commands (docs/adr/0041): tesseract.js in the Hub process, reading the
 * English data shipped in `packages/hub/vendor/`, never downloaded. Ported from the Xenon plugin
 * (`ocrData.ts`, `OmniVisionService.performOcr`). Nothing read here leaves the Hub.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { createLogger } from '@xenon-device-management/core';
import type { OcrWordBox } from './ocrTextMatch';

const log = createLogger('Ocr');

export const OCR_LANGUAGE = 'eng';
/** `dist/vision` and `src/vision` both sit two levels below the package. */
export const OCR_DATA_DIR = path.join(__dirname, '..', '..', 'vendor');
/** The shipped file's SHA-256 (vendor/README.md). */
export const OCR_DATA_SHA256 = '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91';
/** A worker that would not start is not tried again for this long. */
export const OCR_START_RETRY_MS = 60_000;
export const OCR_READ_TIMEOUT_MS = 30_000;
const CONTRAST = 1.2;

export class OcrError extends Error {}

export interface OcrResult {
  text: string;
  /** In the screenshot's pixels; confidence 0 to 100. */
  words: OcrWordBox[];
}

/** At most this many reads wait for the one worker; another is refused at once. */
export const OCR_MAX_WAITING = 8;

export interface OcrReadOptions {
  /** Aborted by a caller that gave up: a read still waiting is dropped, never run. */
  signal?: AbortSignal;
}

/** What reads text off a screenshot; tests give a fake. */
export interface OcrReader {
  read(png: Buffer, options?: OcrReadOptions): Promise<OcrResult>;
  /** Reads queued or running; a caller that can do without OCR skips it when this is high. */
  readonly waiting?: number;
}

const HOCR_WORD =
  /<span[^>]*class=['"]ocrx?_word['"][^>]*title=['"]bbox (\d+) (\d+) (\d+) (\d+); x_wconf (\d+)['"]>([^<]+)<\/span>/g;

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

/** Words from Tesseract's hOCR: the most complete of its outputs for sparse mobile screens. */
export function wordsFromHocr(hocr: string): OcrWordBox[] {
  const words: OcrWordBox[] = [];
  for (const m of hocr.matchAll(HOCR_WORD)) {
    const text = m[6].replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e] ?? e).trim();
    if (!text) continue;
    words.push({
      x0: Number(m[1]),
      y0: Number(m[2]),
      x1: Number(m[3]),
      y1: Number(m[4]),
      text,
      confidence: Number(m[5]),
    });
  }
  return words;
}

/** Words from Tesseract's TSV: level 5 rows with a confidence above 0. */
export function wordsFromTsv(tsv: string): OcrWordBox[] {
  const words: OcrWordBox[] = [];
  for (const line of tsv.split(/\r?\n/).slice(1)) {
    const cols = line.split('\t');
    if (cols.length < 12) continue;
    const text = cols[11]?.trim();
    const confidence = Number(cols[10]);
    if (Number(cols[0]) !== 5 || !text || !(confidence > 0)) continue;
    const [left, top, width, height] = cols.slice(6, 10).map(Number);
    words.push({ x0: left, y0: top, x1: left + width, y1: top + height, text, confidence });
  }
  return words;
}

/** Words from the structured result (`data.words`, else blocks → paragraphs → lines). */
function wordsFromData(data: any): OcrWordBox[] {
  const raw: any[] = Array.isArray(data?.words) ? [...data.words] : [];
  if (raw.length === 0) {
    for (const block of data?.blocks ?? []) {
      for (const para of block?.paragraphs ?? []) {
        for (const line of para?.lines ?? []) raw.push(...(line?.words ?? []));
      }
    }
  }
  const out: OcrWordBox[] = [];
  for (const w of raw) {
    const text = String(w?.text ?? '').trim();
    const b = w?.bbox;
    const confidence = Number(w?.confidence ?? 0);
    if (!text || !b) continue;
    const box = [b.x0, b.y0, b.x1, b.y1];
    if (box.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      out.push({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, text, confidence });
    }
  }
  return out;
}

/**
 * Tesseract in sparse-text mode, one read at a time. A failed read ends the worker and the next
 * read starts a fresh one; a worker that would not start is remembered for a minute, since
 * tesseract.js hands back no worker to end.
 */
export class TesseractOcr implements OcrReader {
  private worker: Promise<Tesseract.Worker> | null = null;
  private startFailure: { at: number; error: Error } | null = null;
  private dataChecked = false;
  private queue: Promise<unknown> = Promise.resolve();

  private readonly dataDir: string;
  private readonly timeoutMs: number;

  constructor(dataDir = OCR_DATA_DIR, timeoutMs = OCR_READ_TIMEOUT_MS) {
    this.dataDir = dataDir;
    this.timeoutMs = timeoutMs;
  }

  private queued = 0;

  get waiting(): number {
    return this.queued;
  }

  read(png: Buffer, options: OcrReadOptions = {}): Promise<OcrResult> {
    if (this.queued >= OCR_MAX_WAITING) {
      return Promise.reject(new OcrError('OCR is busy; try again shortly'));
    }
    this.queued++;
    const run = this.queue
      .then(() => {
        if (options.signal?.aborted) throw new OcrError('the OCR read was given up');
        return this.readNow(png);
      })
      .finally(() => this.queued--);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.then((w) => w.terminate()).catch(() => undefined);
  }

  private async readNow(png: Buffer): Promise<OcrResult> {
    if (!png.length) throw new OcrError('the screenshot is empty');
    const prepared = await sharp(png)
      .greyscale()
      .linear(CONTRAST, -(128 * CONTRAST) + 128)
      .sharpen()
      .png()
      .toBuffer()
      .catch(() => png);
    const worker = await this.start();
    let timer: NodeJS.Timeout | undefined;
    try {
      const job = worker.recognize(
        prepared,
        {},
        { hocr: true, tsv: true, blocks: true, text: true },
      );
      job.catch(() => undefined);
      const result: any = await Promise.race([
        job,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new OcrError(`OCR took longer than ${this.timeoutMs / 1000} s`)),
            this.timeoutMs,
          );
        }),
      ]);
      const data = result?.data ?? {};
      let words = wordsFromData(data);
      const hocr = typeof data.hocr === 'string' ? wordsFromHocr(data.hocr) : [];
      if (hocr.length > words.length) words = hocr;
      if (words.length === 0 && typeof data.tsv === 'string') words = wordsFromTsv(data.tsv);
      return { text: String(data.text ?? ''), words };
    } catch (err) {
      // A worker that failed or overran is not trusted with the next read.
      const failed = this.worker;
      this.worker = null;
      void failed?.then((w) => w.terminate()).catch(() => undefined);
      throw err instanceof OcrError ? err : new OcrError(`OCR failed: ${(err as Error)?.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async start(): Promise<Tesseract.Worker> {
    if (this.worker) return this.worker;
    const recent = this.startFailure;
    if (recent && Date.now() - recent.at < OCR_START_RETRY_MS) throw recent.error;
    const starting = (async () => {
      await this.checkData();
      let failed!: (err: Error) => void;
      const failure = new Promise<never>((_, reject) => (failed = reject));
      // Once started, a later job's error still rejects this promise, which nobody awaits then.
      failure.catch(() => undefined);
      const worker = Tesseract.createWorker(OCR_LANGUAGE, Tesseract.OEM.LSTM_ONLY, {
        langPath: this.dataDir,
        cacheMethod: 'none',
        gzip: true,
        // Without a handler tesseract.js throws a job's failure where nothing can catch it.
        errorHandler: (err: unknown) => {
          log.warn(`OCR: ${err}`);
          failed(new OcrError(`OCR can't start: ${err}`));
        },
      });
      const started = await Promise.race([worker, failure]);
      await Promise.race([
        started.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT }),
        failure,
      ]);
      return started;
    })();
    this.worker = starting;
    try {
      const worker = await starting;
      this.startFailure = null;
      return worker;
    } catch (err) {
      this.worker = null;
      const error = err instanceof OcrError ? err : new OcrError(`OCR can't start: ${err}`);
      this.startFailure = { at: Date.now(), error };
      throw error;
    }
  }

  /** tesseract.js throws from its message handler on data it cannot load: refuse it first. */
  private async checkData(): Promise<void> {
    if (this.dataChecked) return;
    const file = path.join(this.dataDir, `${OCR_LANGUAGE}.traineddata.gz`);
    let data: Buffer;
    try {
      data = await fs.promises.readFile(file);
    } catch {
      throw new OcrError(`OCR can't start: its language data is missing (${file})`);
    }
    if (crypto.createHash('sha256').update(data).digest('hex') !== OCR_DATA_SHA256) {
      throw new OcrError(`OCR can't start: its language data is damaged (${file})`);
    }
    this.dataChecked = true;
  }
}
