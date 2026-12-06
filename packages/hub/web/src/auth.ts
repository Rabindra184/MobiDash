import { parseSsoRoute, type SsoRoute } from './ssoModel';

/* Pure sign-in helpers for the dashboard: which credential headers a request carries, how a
   failed response is classified, the stream query string and the one-time-link hash routes.
   No React and no DOM globals, so the Hub's mocha suite can test it directly
   (packages/hub/test/dashboard/web-auth.spec.ts). */

/**
 * How the browser is signed in.
 * - `cookie`: email/password; the Hub's HttpOnly session cookie, CSRF token held in memory.
 * - `key`: an API key the user pasted, kept in localStorage `xenon.apiKey`.
 * - `open`: a development Hub with no `XENON_API_KEY` treats every caller as the bootstrap admin.
 */
export type AuthMode = 'cookie' | 'key' | 'open';

export const CSRF_HEADER = 'X-Xenon-CSRF';
export const API_KEY_HEADER = 'X-Xenon-API-Key';

export interface AuthState {
  mode: AuthMode;
  /** Only in key mode. */
  apiKey: string | null;
  /** Only in cookie mode; from `/me` or the sign-in response, never persisted. */
  csrfToken: string | null;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isMutating(method: string | undefined): boolean {
  return MUTATING.has((method ?? 'GET').toUpperCase());
}

/**
 * The credential headers for one request: the API key only when signed in with a key, the CSRF
 * token only on a cookie-authenticated mutation. Caller headers are kept.
 */
export function authHeaders(
  state: AuthState,
  method: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (state.mode === 'key' && state.apiKey) headers[API_KEY_HEADER] = state.apiKey;
  if (state.mode === 'cookie' && state.csrfToken && isMutating(method)) {
    headers[CSRF_HEADER] = state.csrfToken;
  }
  return headers;
}

/**
 * Query parameters for a URL a browser element loads by itself (`<img>`, `<video>`, WebSocket).
 * Never a key: a cookie session sends its cookie, key sign-in a short-lived view-only stream
 * token (`token`, minted by the caller, ADR-0015). Empty values are left out.
 */
export function mediaQuery(extra: Record<string, string | null> = {}): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(extra)) if (v !== null && v !== '') params.set(k, v);
  return params.toString();
}

/** Appends `mediaQuery` to a path, with `?` only when there is something to add. */
export function withMediaQuery(path: string, extra: Record<string, string | null> = {}): string {
  const q = mediaQuery(extra);
  return q ? `${path}?${q}` : path;
}

/** True when media URLs need a stream token: only key sign-in has no cookie to send. */
export const needsStreamToken = (state: AuthState): boolean =>
  state.mode === 'key' && !!state.apiKey;

export type FailureKind =
  /** 401: no or expired credential; the only failure that returns to the sign-in form. */
  | 'unauthenticated'
  /** 403: a missing permission (or a CSRF refusal). */
  | 'forbidden'
  | 'other';

export function classifyFailure(status: number): FailureKind {
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'forbidden';
  return 'other';
}

/** The server's `error` text from a JSON error body, else the raw text, else the status text. */
export function errorMessage(status: number, statusText: string, rawBody: string): string {
  const parsed = parseJson(rawBody);
  if (parsed && typeof parsed === 'object' && typeof (parsed as any).error === 'string') {
    return (parsed as any).error;
  }
  return rawBody.trim() || statusText || `HTTP ${status}`;
}

/**
 * The message a person should read for a failed response whose body may be
 * `{ error: <code>, message: <sentence> }` (the v1 webhook routes); else as `errorMessage`.
 */
export function failureText(status: number, statusText: string, rawBody: string): string {
  const body = parseJson(rawBody) as { message?: unknown } | null;
  if (body && typeof body === 'object' && typeof body.message === 'string' && body.message) {
    return body.message;
  }
  return errorMessage(status, statusText, rawBody);
}

/**
 * The sentence to show on a sign-in page for a failed request: the Hub's `message` when it sent
 * one beside a code (`ip_not_allowed`), else the error's own text.
 */
export function signInErrorText(err: unknown): string {
  const e = err as { detail?: string; message?: string } | null | undefined;
  return e?.detail || e?.message || String(err);
}

export function parseJson(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export type LinkRoute = { kind: 'invite' | 'reset'; token: string };

/** `#/watch/<stream token>`, a share link the Hub builds (ADR-0015). Anything else is null. */
export function parseWatchRoute(hash: string): string | null {
  const m = /^#\/watch\/(xst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\/?$/.exec(hash ?? '');
  return m ? m[1] : null;
}

/**
 * `#/oauth/consent/<id>`, where the Hub's authorize step sends an agent's sign-in (ADR-0045).
 * The id names a consent request, not a credential: only the person who opens it first, signed
 * in, can answer it. Anything else is null.
 */
export function parseConsentRoute(hash: string): string | null {
  const m = /^#\/oauth\/consent\/([0-9a-f-]{36})\/?$/.exec(hash ?? '');
  return m ? m[1] : null;
}

/** Where a tab keeps the consent request a sign-in interrupted (`web/src/consentReturn.ts`). */
export interface ConsentStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PENDING_CONSENT = 'xenon.oauthConsent';

/**
 * Keeps the consent request across a Microsoft sign-in, whose callback lands on `/xenon/` without
 * the hash. Per tab (sessionStorage), and only the request's id; null forgets it.
 */
export function rememberConsent(store: ConsentStore | null, id: string | null): void {
  try {
    if (id) store?.setItem(PENDING_CONSENT, id);
    else store?.removeItem(PENDING_CONSENT);
  } catch {
    /* storage off: a signed-out person opens the agent's link again after signing in */
  }
}

/** The consent request a sign-in interrupted in this tab, if the page opened with no route. */
export function pendingConsent(store: ConsentStore | null, hash: string): string | null {
  if (hash && hash !== '#' && hash !== '#/') return null;
  try {
    const id = store?.getItem(PENDING_CONSENT) ?? null;
    return id && parseConsentRoute(`#/oauth/consent/${id}`) ? id : null;
  } catch {
    return null;
  }
}

/** `#/invite/<token>` and `#/reset/<token>`, the links the Hub builds. Anything else is null. */
export function parseLinkRoute(hash: string): LinkRoute | null {
  const m = /^#\/(invite|reset)\/([A-Za-z0-9_-]+)\/?$/.exec(hash ?? '');
  return m ? { kind: m[1] as LinkRoute['kind'], token: m[2] } : null;
}

/**
 * The page a one-time link or an SSO redirect in the hash opens before any sign-in: an invitation
 * or reset (`#/invite/…`, `#/reset/…`), or the Hub's SSO result (`#/sso-denied`, `#/sso-test`).
 * Pure: stripping is a separate step (stripGateHash), so a render React repeats reads the same.
 */
export function gateRouteFromHash(
  hash: string,
): { kind: 'link'; link: LinkRoute } | { kind: 'sso'; route: SsoRoute } | null {
  const link = parseLinkRoute(hash);
  if (link) return { kind: 'link', link };
  const route = parseSsoRoute(hash);
  return route ? { kind: 'sso', route } : null;
}

/** What the gate needs of `window`, passed in so this module touches no DOM global. */
export interface GateWindow {
  location: { hash: string; pathname: string; search: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
}

/** The gate's first phase. Changes nothing, so asking again gives the same answer. */
export function readGatePhase(win: GateWindow) {
  return gateRouteFromHash(win.location.hash) ?? ({ kind: 'probing' } as const);
}

/** Drops the hash from the address bar and this history entry, so a link's token does not stay. */
export function stripGateHash(win: GateWindow): void {
  win.history.replaceState(null, '', win.location.pathname + win.location.search);
}

/**
 * Settles the sign-in mode from a successful `/me`: a CSRF token means the cookie authenticated it
 * (any stored key is then dropped by the caller), else a stored key, else open development mode.
 * The Hub lets an explicit key win over the cookie, so a request that sent the stored key is
 * answered as that key (no CSRF token) whether or not a cookie rode along.
 */
export function modeFromMe(
  me: { csrfToken?: string | null; actor?: { type?: string } },
  storedKey: string | null,
): AuthMode {
  if (me.csrfToken) return 'cookie';
  if (storedKey) return 'key';
  return me.actor?.type === 'bootstrap' ? 'open' : 'key';
}

export function hasPermission(permissions: readonly string[] | undefined, perm: string): boolean {
  return !!permissions && permissions.includes(perm);
}
