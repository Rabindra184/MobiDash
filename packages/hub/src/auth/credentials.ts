import type * as http from 'http';

export type KeyCredential = {
  kind: 'key';
  key: string;
  source: 'header' | 'bearer' | 'basic' | 'query' | 'handshake';
};

/**
 * An explicit credential that was present but could not be read (an empty `X-Xenon-API-Key`,
 * `Bearer a b`, Basic without a password, an unknown scheme). It resolves to no principal: the
 * request is 401, never authenticated by the cookie beside it nor by open dev mode.
 */
export type InvalidCredential = { kind: 'invalid'; source: 'header' | 'authorization' };

/** One credential per request: an explicit key, else the ambient session cookie. */
export type Credential = { kind: 'cookie'; token: string } | KeyCredential | InvalidCredential;

export const SESSION_COOKIE = 'xenon_session';

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

/**
 * The only paths where `?apiKey=` is a credential: what a browser loads by itself and so cannot
 * give a header (the stream viewer WebSocket, the control MJPEG stream an `<img>` shows, a session
 * recording a `<video>` plays). Anchored at both ends and matched on the full raw path (before
 * any dot-segment or percent decoding), method GET only; anywhere else a query key is ignored. Keep it in step with the dashboard's
 * `mediaUrl`/`screenUrl` (web/src/api.ts) and docs/spec/api-contracts.md.
 */
export const QUERY_KEY_PATHS: readonly RegExp[] = [
  /^\/xenon\/api\/v1\/devices\/[^/]+\/screen$/,
  /^\/xenon\/api\/control\/[^/]+\/stream$/,
  /^\/xenon\/api\/dashboard\/session\/[^/]+\/video$/,
];

// GET only: a HEAD goes through the same handlers, and the media paths need nothing else.
const QUERY_KEY_METHODS = new Set(['GET']);

/**
 * The request's full URL: Express strips a mount prefix from `req.url` (and keeps the original in
 * `originalUrl`); a raw upgrade request has only `url`.
 */
function fullUrl(req: http.IncomingMessage): string | undefined {
  return (req as { originalUrl?: string }).originalUrl ?? req.url;
}

/**
 * The `?apiKey=` value when this request is on an allow-listed media path, else null. The path is
 * matched as the router sees it, raw and undecoded: a normalised path (`URL` collapses `..`,
 * `%2e%2e` and backslashes) could name a media path while Express routes the request elsewhere.
 */
function queryKey(req: http.IncomingMessage): string | null {
  const method = (req.method ?? 'GET').toUpperCase();
  const url = fullUrl(req);
  if (!url || !QUERY_KEY_METHODS.has(method)) return null;
  // Paths only from the request itself, never a URL with its own host ('//evil/...').
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const rawPath = url.slice(0, q);
  if (!QUERY_KEY_PATHS.some((re) => re.test(rawPath))) return null;
  try {
    return new URLSearchParams(url.slice(q + 1).split('#')[0]).get('apiKey') || null;
  } catch {
    // A query that cannot be parsed carries no credential.
    return null;
  }
}

/**
 * Finds the credential on a request. An explicit credential wins over the ambient session cookie:
 * `X-Xenon-API-Key`, then Bearer, then the Basic password (the username is ignored), then
 * `?apiKey=` on the media paths of `QUERY_KEY_PATHS` only; only a request carrying none of them (not
 * even a malformed one, which is an `InvalidCredential`) is
 * authenticated by the `xenon_session` cookie. The cookie is then not consulted at all, so a key
 * that fails is 401, never the cookie's user.
 */
export function extractCredential(req: http.IncomingMessage): Credential | null {
  const key = extractKey(req);
  if (key) return key;
  const cookie = cookieValue(headerValue((req.headers ?? {}).cookie), SESSION_COOKIE);
  return cookie ? { kind: 'cookie', token: cookie } : null;
}

function extractKey(req: http.IncomingMessage): KeyCredential | InvalidCredential | null {
  const headers = req.headers ?? {};

  const rawApiKey = headers['x-xenon-api-key'];
  if (rawApiKey !== undefined) {
    const apiKey = headerValue(rawApiKey)?.trim();
    return apiKey
      ? { kind: 'key', key: apiKey, source: 'header' }
      : { kind: 'invalid', source: 'header' };
  }

  const rawAuth = headers.authorization;
  if (rawAuth !== undefined) {
    const auth = headerValue(rawAuth) ?? '';
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (bearer) return { kind: 'key', key: bearer[1], source: 'bearer' };
    const basic = /^Basic\s+(\S+)\s*$/i.exec(auth);
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      const password = colon < 0 ? '' : decoded.slice(colon + 1);
      if (password) return { kind: 'key', key: password, source: 'basic' };
    }
    // Present but unreadable: an explicit credential that failed.
    return { kind: 'invalid', source: 'authorization' };
  }

  const q = queryKey(req);
  if (q) return { kind: 'key', key: q, source: 'query' };
  return null;
}
