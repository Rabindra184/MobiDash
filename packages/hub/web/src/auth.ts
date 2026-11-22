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
 * Query parameters that authenticate a URL a browser element loads by itself (`<img>`, `<video>`,
 * WebSocket). Only key sign-in puts the key in a URL; a cookie session sends its cookie instead.
 */
export function authQuery(state: AuthState, extra: Record<string, string | null> = {}): string {
  const params = new URLSearchParams();
  if (state.mode === 'key' && state.apiKey) params.set('apiKey', state.apiKey);
  for (const [k, v] of Object.entries(extra)) if (v !== null && v !== '') params.set(k, v);
  return params.toString();
}

/** Appends `authQuery` to a path, with `?` only when there is something to add. */
export function withAuthQuery(
  path: string,
  state: AuthState,
  extra: Record<string, string | null> = {},
): string {
  const q = authQuery(state, extra);
  return q ? `${path}?${q}` : path;
}

export type FailureKind =
  /** 401: no or expired credential; the only failure that returns to the sign-in form. */
  | 'unauthenticated'
  /** 403 on an instance-wide route that needs a platform administrator. */
  | 'legacy-forbidden'
  /** 403 for any other missing permission (or a CSRF refusal). */
  | 'forbidden'
  | 'other';

export function classifyFailure(status: number, body: unknown): FailureKind {
  if (status === 401) return 'unauthenticated';
  if (status === 403) {
    const permission =
      body && typeof body === 'object' ? (body as { permission?: unknown }).permission : undefined;
    return permission === 'legacy:access' ? 'legacy-forbidden' : 'forbidden';
  }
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

export function parseJson(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export type LinkRoute = { kind: 'invite' | 'reset'; token: string };

/** `#/invite/<token>` and `#/reset/<token>`, the links the Hub builds. Anything else is null. */
export function parseLinkRoute(hash: string): LinkRoute | null {
  const m = /^#\/(invite|reset)\/([A-Za-z0-9_-]+)\/?$/.exec(hash ?? '');
  return m ? { kind: m[1] as LinkRoute['kind'], token: m[2] } : null;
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
