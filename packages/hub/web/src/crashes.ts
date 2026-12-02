// A session's crashes and ANRs (docs/adr/0058): helpers for the session page's Crashes section.

import type { SessionArtifact, SessionCrash } from './types';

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

/**
 * The device log a crash's "Open crash report" opens: `artifact` is the stored report's file
 * name, so it is found by name among the session's device logs. Null when the crash names no
 * report or the report is not (yet) among them.
 */
export function crashReportLogId(
  crash: Pick<SessionCrash, 'artifact'>,
  logs: readonly Pick<SessionArtifact, 'id' | 'name'>[] | null,
): string | null {
  if (!crash.artifact || !logs) return null;
  return logs.find((l) => l.name === crash.artifact)?.id ?? null;
}
