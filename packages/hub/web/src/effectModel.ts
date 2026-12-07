/**
 * How a command's action effect (`xenon:actionEffect`, ADR-0062) reads on the timeline. Pure (no
 * React) so the Hub's mocha can test it: test/dashboard/web-effect.spec.ts.
 */
import type { TimelineEntry } from './types';

type Effect = NonNullable<TimelineEntry['effect']>;

/** Plain words for why a check could not tell; information, not an alarm. */
const UNKNOWN_WORDS: Record<NonNullable<Effect['reason']>, string> = {
  blind: 'The screen could not be read where this was done',
  webview: 'Not checked in a web view',
  read_failed: 'The screen could not be read',
  timeout: 'The device was slow to answer',
  budget: 'The check ran out of time',
  late: 'The screen changed after the wait',
  unsupported: 'Not checked on this driver',
};

/**
 * The words a row shows, or null when there is nothing to say (`changed` is the normal case and
 * would be noise on every row). A typed-text mismatch is the sharper finding, so it wins. The
 * settle time is per session and not stored per command, so no number is claimed.
 */
export function effectLabel(effect: TimelineEntry['effect']): string | null {
  if (!effect) return null;
  if (effect.typed === 'mismatch') return 'Typed text did not match';
  if (effect.result === 'no_effect') return 'No change within the settle time';
  if (effect.result === 'unknown')
    return effect.reason ? UNKNOWN_WORDS[effect.reason] : 'Not checked';
  return null;
}

/** Whether the row is one the "No effect or mismatch only" filter keeps: a no-effect or mismatch finding. */
export const hasNoEffectFinding = (e: TimelineEntry): boolean =>
  e.kind === 'command' && (e.effect?.result === 'no_effect' || e.effect?.typed === 'mismatch');

/**
 * Anchored on the first failed command, as the failure panel's "First failed command" is: a later
 * failure is usually fallout, so a no-effect between two failures is not offered for the second.
 * The nearest command with no effect before the first failed command, and how many steps (by the
 * timeline's own numbering) it was before that failure; null with no failure or none before it.
 */
export function lastNoEffectBeforeFailure(
  entries: TimelineEntry[],
): { entry: TimelineEntry; stepsBefore: number } | null {
  const commands = entries.filter((e) => e.kind === 'command').sort((a, b) => a.seq - b.seq);
  const failure = commands.find((e) => (e.status ?? 0) >= 400);
  if (!failure) return null;
  for (let i = commands.length - 1; i >= 0; i--) {
    const e = commands[i]!;
    if (e.seq < failure.seq && e.effect?.result === 'no_effect') {
      return { entry: e, stepsBefore: failure.seq - e.seq };
    }
  }
  return null;
}
