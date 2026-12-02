// A session's crashes and ANRs (docs/adr/0058): helpers for the session page's Crashes section.

import type { SessionCrash } from './types';

export const crashKindWord = (kind: SessionCrash['kind']): string =>
  kind === 'anr' ? 'Not responding' : 'Crash';

/** The first line with text, trimmed: what a collapsed row shows. */
export function firstLine(summary: string): string {
  for (const line of summary.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

/** Oldest first, ties by id so the order is stable between polls. */
export const sortCrashes = (crashes: readonly SessionCrash[]): SessionCrash[] =>
  [...crashes].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
