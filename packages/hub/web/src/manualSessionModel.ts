// Manual sessions (the dashboard's take control) as the dashboard words them: kept only when the
// tester keeps them, deleted a grace period after they end otherwise, and never passed or failed.
// No React and no network here, so the wording can be tested on its own
// (test/dashboard/web-manual-sessions.spec.ts).

/**
 * Whether this sign-in may ask for a manual session, as the Hub decides it (`mayStartManual`): a
 * person, by cookie or by a key they own. The bootstrap key, a service account's key and open
 * development mode take control as before, as an ordinary session (the Hub would refuse
 * `manual`), with nothing to keep.
 */
export const mayStartManual = (
  me: { actor?: { type?: string } } | null | undefined,
  mode: 'cookie' | 'key' | 'open',
): boolean => me?.actor?.type === 'user' && (mode === 'cookie' || mode === 'key');

/** Why the Hub says a manual session was kept (`kept_reason`). */
export type KeptReason = 'keep' | 'recording' | 'screenshot' | 'mark' | 'bookmark' | 'backfill';

/** The reason in words, after "Kept": the tester's Keep, or the evidence that kept it. */
const KEPT_REASON_WORDS: Record<string, string> = {
  keep: 'by you',
  recording: 'recording started',
  screenshot: 'screenshot taken',
  mark: 'mark added',
  bookmark: 'bookmark added',
};

/** Said on every control that stores evidence while the session is not kept. */
export const KEEPS_NOTICE = 'Keeps this session.';

/** `24` → `24 hours`; `1` → `1 hour`. The Hub's grace is whole hours. */
export const graceWords = (hours: number): string => `${hours} ${hours === 1 ? 'hour' : 'hours'}`;

/**
 * The line under Remote control's controls while the session is not kept. Without the grace
 * (the Hub could not be asked) it says no number rather than a wrong one.
 */
export function unkeptLine(graceHours: number | null): string {
  if (graceHours === null) return 'Not kept. Deleted after you finish.';
  if (graceHours === 0) return 'Not kept. Deleted when you finish.';
  return `Not kept. Deleted ${graceWords(graceHours)} after you finish.`;
}

/** The line once kept: `Kept by you`, `Kept: recording started`, or `Kept` with no reason known. */
export function keptLine(reason: string | null): string {
  const words = reason ? KEPT_REASON_WORDS[reason] : undefined;
  if (!words) return 'Kept';
  return reason === 'keep' ? `Kept ${words}` : `Kept: ${words}`;
}

/** What the control does, plus the notice while it would keep the session. */
export const withKeepNotice = (title: string, unkept: boolean): string =>
  unkept ? `${title}. ${KEEPS_NOTICE}` : title;

/** `2h 5m`, `12m`, or `less than a minute`: how long is left, without ticking seconds. */
export function timeLeft(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h}h ${minutes % 60}m` : `${minutes}m`;
}

/**
 * When one of the "Recent manual sessions" goes: `purgeAt` is null while it runs, so the grace
 * is said instead; past `purgeAt` it is only waiting for the Hub's sweep.
 */
export function deletedIn(purgeAt: string | null, now: number, graceHours: number | null): string {
  if (purgeAt === null) {
    if (graceHours === null) return 'Deleted after you finish';
    if (graceHours === 0) return 'Deleted when you finish';
    return `Deleted ${graceWords(graceHours)} after you finish`;
  }
  const left = Date.parse(purgeAt) - now;
  return left > 0 ? `Deleted in ${timeLeft(left)}` : 'Deleted soon';
}

/**
 * A manual session has no result: `Running` while it runs, else `Ended`, whatever status it was
 * stored with (usually `failed`, a lapsed lease). Null for a test run, which keeps its verdict.
 */
export function manualStatus(s: {
  origin?: string | null;
  status: string;
}): 'Running' | 'Ended' | null {
  if (s.origin !== 'manual') return null;
  return s.status === 'running' ? 'Running' : 'Ended';
}

/**
 * Kept state for a held session the page did not create in this tab: listed among the caller's
 * recent manual sessions means not kept; missing means kept, reason unknown. Never asks the keep
 * route, which would keep it.
 */
export function keptStateOf(
  sessionId: string,
  recent: { id: string }[],
): { kept: false } | { kept: true; reason: null } {
  return recent.some((s) => s.id === sessionId) ? { kept: false } : { kept: true, reason: null };
}

/**
 * The live activity line for a session's end. A manual session `ended`, never passed or failed;
 * a test run says its status as before.
 */
export function sessionEndActivity(payload: {
  id?: string;
  status?: string;
  origin?: string;
  failure_reason?: string;
}): { kind: 'end' | 'fail' | 'pass'; msg: string; sub: string } {
  const id = payload.id ?? '?';
  const sub = payload.failure_reason ?? '';
  if (payload.origin === 'manual') return { kind: 'end', msg: `Session ${id} ended`, sub };
  return {
    kind: payload.status === 'failed' ? 'fail' : 'pass',
    msg: `Session ${id} ${payload.status ?? 'stopped'}`,
    sub,
  };
}

/**
 * The words to show for a failed call: the Hub's sentence (`message`, kept as `detail`) when it
 * sent one, such as why another person's session cannot store anything yet, else its code.
 */
export const failureWords = (err: unknown, fallback: string): string => {
  const e = err as { detail?: unknown; message?: unknown } | null;
  if (typeof e?.detail === 'string' && e.detail) return e.detail;
  if (typeof e?.message === 'string' && e.message) return e.message;
  return fallback;
};
