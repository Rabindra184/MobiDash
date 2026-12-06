/**
 * Text a test sends (ids, labels, failure messages) made storable, one way for every path in:
 * the JUnit and JSON report readers, and the session's capabilities, scripts and REST calls.
 * Postgres text refuses NUL, and a lone UTF-16 surrogate has no UTF-8 form.
 */

/** Without NUL. */
export const noNul = (text: string): string =>
  text.includes('\u0000') ? text.split('\u0000').join('') : text;

/** Cut to `max` UTF-16 units, never in the middle of a surrogate pair. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A lone surrogate (from a `\ud800` escape or character reference) has no UTF-8 form. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Every lone surrogate replaced by U+FFFD, which keeps the length. */
export const wellFormed = <T extends string | null | undefined>(text: T): T =>
  (typeof text === 'string' ? text.replace(LONE_SURROGATE, '\ufffd') : text) as T;

/** A failure message: without NUL, cut to `max`, well formed; null when nothing is left. */
export function messageText(text: string, max: number): string | null {
  const out = wellFormed(cut(noNul(text), max));
  return out.length > 0 ? out : null;
}
