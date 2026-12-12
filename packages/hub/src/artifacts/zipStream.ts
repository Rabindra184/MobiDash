/**
 * A ZIP streamed to an HTTP response from text and stored artifacts (bug reports, ADR-0036; proof
 * bundles, ADR-0037).
 *
 * - Artifacts are opened one at a time, when the archive reaches them: an object opened early would
 *   sit idle behind a large video and its connection could be reset.
 * - A failure after the first byte destroys the response, so the client sees a broken download, not
 *   a 200 with a ZIP cut short.
 * - Media is stored, not deflated again.
 */
import archiver from 'archiver';
import { once } from 'events';
import type { Writable } from 'stream';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';

const log = createLogger('ZipStream');

export type ZipEntry =
  | { name: string; text: string }
  | { name: string; open: () => Promise<NodeJS.ReadableStream | null>; store?: boolean };

/** A limit on how many archives are built at once, taken while one streams. */
export class ZipSlots {
  private running = 0;
  constructor(private readonly max: number) {}
  take(): (() => void) | null {
    if (this.running >= this.max) return null;
    this.running++;
    let released = false;
    return () => {
      if (!released) this.running--;
      released = true;
    };
  }
}

/** The response headers of a ZIP download. */
export function zipHeaders(res: Response, fileName: string): void {
  res.status(200);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'private, no-store');
}

/**
 * Write `entries` to `out` as a ZIP. Resolves once the archive is finished or `out` went away;
 * never throws: a failure destroys `out`.
 */
export async function writeZip(out: Writable, entries: ZipEntry[]): Promise<void> {
  const zip = archiver('zip', { zlib: { level: 6 } });
  let gone = false;
  out.on('close', () => {
    gone = true;
    zip.abort();
  });
  const finished = new Promise<void>((resolve) => {
    out.on('close', resolve);
    out.on('finish', resolve);
  });
  zip.pipe(out);
  try {
    for (const entry of entries) {
      if (gone) break;
      let source: NodeJS.ReadableStream | null = null;
      if ('text' in entry) {
        zip.append(entry.text, { name: entry.name });
      } else {
        source = await entry.open();
        if (!source) continue;
        zip.append(source as any, { name: entry.name, store: entry.store === true });
      }
      // The next object is opened only once this one is in the archive. An archive error
      // rejects `once`; a source's own error might never reach the archive, so it races too.
      const added = once(zip, 'entry');
      const broke = source
        ? once(source as any, 'error').then(([err]) => {
            throw err;
          })
        : null;
      broke?.catch(() => undefined);
      added.catch(() => undefined);
      await (broke ? Promise.race([added, broke]) : added);
    }
    if (!gone) await zip.finalize();
    await finished;
  } catch (err: any) {
    log.warn(`archive failed: ${err?.message ?? err}`);
    zip.abort();
    // A broken download, never a ZIP that looks whole: the response ends without its last chunk.
    // No error object, which would be an `error` event with nobody listening.
    out.destroy();
  }
}
