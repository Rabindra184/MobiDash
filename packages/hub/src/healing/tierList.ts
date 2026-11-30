/**
 * Which healing tiers a session asked for (docs/adr/0047). No imports: `pluginCompat` reads it,
 * and capability translation stays free of image and provider code.
 */

/** The plugin's tier numbers: 1 Resilio, 2 Fuzzy XML, 3 OCR, 4 Visual AI, 5 LLM. */
export type TierNumber = 1 | 2 | 3 | 4 | 5;
/** The tiers that never send anything off the Hub. */
export const LOCAL_HEALING_TIERS: readonly TierNumber[] = [1, 2, 3];
/**
 * What a session that names no tiers gets: everything but the LLM. Visual AI still needs the
 * organisation's "send screenshots"; the LLM is sent the page itself, so a session asks for it by
 * name, and the organisation turns on "send page source" (ADR-0047).
 */
export const DEFAULT_HEALING_TIERS: readonly TierNumber[] = [1, 2, 3, 4];

const isTierList = (raw: unknown): raw is TierNumber[] =>
  Array.isArray(raw) && raw.every((t) => Number.isInteger(t) && t >= 1 && t <= 5);

/**
 * The plugin's `coerceHealingTiersCap`, ported unchanged in effect. The list is a privacy control
 * (a session leaves out 4 and 5 to keep its screen from the AI provider), so a value that cannot
 * be read fails closed for the AI tiers: not set is undefined (the default), a list of tier
 * numbers 1 to 5 is exactly those (`[]` none), and anything else is the local tiers.
 */
export function coerceHealingTiers(raw: unknown): TierNumber[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  return isTierList(raw) ? [...new Set(raw)] : [...LOCAL_HEALING_TIERS];
}

/** `xenon:healingTiers` (the plugin's `healingTiers` is translated to it), coerced as above. */
export function healingTiersOf(caps: Record<string, unknown>): TierNumber[] | undefined {
  return coerceHealingTiers(caps['xenon:healingTiers']);
}
