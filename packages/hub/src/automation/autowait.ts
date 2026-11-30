/**
 * Autowait (catalogue AUT-013): the plugin's implicit wait, ported from its `services/autowait`.
 * When on, a root find is asked again until it finds something or the timeout passes, and a
 * click, value or clear first waits for its element to be enabled. Off unless the session asks
 * (`xenon:autowait`) or the test turns it on (`xenon: setAutowaitProperties`, or the
 * appium-wait-plugin's `plugin: setWaitPluginProperties`). Pure: the polling is in
 * `AutomationService`.
 */

export interface AutowaitProps {
  enabled: boolean;
  timeoutMs: number;
  intervalMs: number;
  /** The plugin's command names whose enabled check is skipped: `click`, `setValue`, `clear`. */
  excludeEnabledCheck: string[];
}

export const AUTOWAIT_DEFAULTS: AutowaitProps = Object.freeze({
  enabled: false,
  timeoutMs: 10_000,
  intervalMs: 500,
  excludeEnabledCheck: [] as string[],
}) as AutowaitProps;

/** Every wait ends: a longer timeout is cut to this (constitution 13). */
export const AUTOWAIT_MAX_TIMEOUT_MS = 60_000;
/** The plugin allows 0, which would ask the device as fast as it can answer. */
export const AUTOWAIT_MIN_INTERVAL_MS = 50;
const MAX_EXCLUDED = 16;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const number = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/**
 * The fields a payload sets, in the plugin's names or ours: `enabled`; `timeoutMs` or the
 * appium-wait-plugin's `timeout`; `intervalMs`, the plugin's `intervalBetweenAttemptsMs` or the
 * older `intervalBetweenAttempts`; `excludeEnabledCheck`. A field of the wrong type is an error,
 * never quietly dropped: the test would wait differently from what it asked.
 */
export function parseAutowait(
  payload: unknown,
): { props: Partial<AutowaitProps> } | { error: string } {
  if (payload === undefined || payload === null) return { props: {} };
  if (!isObject(payload)) return { error: 'autowait takes an object' };
  const props: Partial<AutowaitProps> = {};

  if (payload.enabled !== undefined) {
    const on = payload.enabled;
    if (on !== true && on !== false && on !== 'true' && on !== 'false') {
      return { error: 'autowait enabled must be true or false' };
    }
    props.enabled = on === true || on === 'true';
  }
  const timeout = payload.timeoutMs ?? payload.timeout;
  if (timeout !== undefined) {
    const n = number(timeout);
    if (n === null || n < 0)
      return { error: 'autowait timeoutMs must be a number of ms, 0 or more' };
    props.timeoutMs = Math.min(Math.trunc(n), AUTOWAIT_MAX_TIMEOUT_MS);
  }
  const interval =
    payload.intervalMs ?? payload.intervalBetweenAttemptsMs ?? payload.intervalBetweenAttempts;
  if (interval !== undefined) {
    const n = number(interval);
    if (n === null || n < 0) {
      return { error: 'autowait intervalMs must be a number of ms, 0 or more' };
    }
    props.intervalMs = Math.min(
      Math.max(Math.trunc(n), AUTOWAIT_MIN_INTERVAL_MS),
      AUTOWAIT_MAX_TIMEOUT_MS,
    );
  }
  if (payload.excludeEnabledCheck !== undefined) {
    const list = payload.excludeEnabledCheck;
    if (!Array.isArray(list) || list.some((c) => typeof c !== 'string')) {
      return { error: 'autowait excludeEnabledCheck must be a list of command names' };
    }
    props.excludeEnabledCheck = [...new Set(list.map((c: string) => c.trim()))]
      .filter((c) => c !== '')
      .slice(0, MAX_EXCLUDED);
  }
  return { props };
}

/**
 * How a find under autowait is paced. `last`: whether the look about to be made at `now`, after
 * `looked` earlier ones, is the last, because the next, one interval later, would come after
 * the deadline (a look exactly at the deadline still counts). The first look is never the last
 * when the timeout is above 0, whatever the clock did meanwhile: otherwise a timeout no longer
 * than the interval (both 500 ms, say) would look once and autowait would be quietly off. A timeout of 0 looks once. `pauseMs`: how long to wait
 * after a look that missed, never past the deadline, so a second look lands at the deadline.
 */
export function findLook(
  props: Pick<AutowaitProps, 'timeoutMs' | 'intervalMs'>,
  looked: number,
  now: number,
  deadline: number,
): { last: boolean; pauseMs: number } {
  const last = looked === 0 && props.timeoutMs > 0 ? false : now + props.intervalMs > deadline;
  return { last, pauseMs: Math.min(props.intervalMs, Math.max(0, deadline - now)) };
}

/** A session's settings with a change applied; the defaults where neither says. */
export function mergeAutowait(
  current: AutowaitProps,
  change: Partial<AutowaitProps>,
): AutowaitProps {
  return {
    ...current,
    ...change,
    excludeEnabledCheck: [...(change.excludeEnabledCheck ?? current.excludeEnabledCheck)],
  };
}

/**
 * What set and get answer: ours, plus the plugin's `intervalBetweenAttemptsMs`, which suites
 * written for the plugin read back.
 */
export function autowaitAnswer(props: AutowaitProps): Record<string, unknown> {
  return {
    enabled: props.enabled,
    timeoutMs: props.timeoutMs,
    intervalMs: props.intervalMs,
    intervalBetweenAttemptsMs: props.intervalMs,
    excludeEnabledCheck: [...props.excludeEnabledCheck],
  };
}

/** The element action a session-relative path is, by the plugin's command name; null for others. */
export function enabledCheckedAction(
  method: string,
  rest: string,
): { elementId: string; command: 'click' | 'setValue' | 'clear' } | null {
  if (method !== 'POST') return null;
  const match = /^\/element\/([^/]+)\/(click|value|clear)$/.exec(rest);
  if (!match) return null;
  let elementId: string;
  try {
    elementId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const command = match[2] === 'value' ? 'setValue' : (match[2] as 'click' | 'clear');
  return { elementId, command };
}

/** The message an enabled wait that ran out answers with (failures/failureCategories.ts reads it). */
export function enabledTimeoutMessage(timeoutMs: number, elementId: string): string {
  return `Autowait timed out after ${timeoutMs} ms waiting for element ${elementId} to be enabled`;
}
