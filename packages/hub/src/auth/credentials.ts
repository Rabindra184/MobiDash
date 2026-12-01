import type * as http from 'http';
import { WEBDRIVER_TOKEN_PREFIX, type StreamTarget } from './StreamTokens';
import { clientAddressOf } from './ipAllowlist';

export type KeyCredential = {
  kind: 'key';
  key: string;
  /** `message`: sent on an open stream viewer socket (`{type: 'auth'}`, ADR-0015). */
  source: 'header' | 'bearer' | 'basic' | 'message';
};

/**
 * An explicit credential that was present but could not be read (an empty `X-Xenon-API-Key`,
 * `Bearer a b`, Basic without a password, an unknown scheme). It resolves to no principal: the
 * request is 401, never authenticated by the cookie beside it nor by open dev mode.
 */
export type InvalidCredential = { kind: 'invalid'; source: 'header' | 'authorization' };

/**
 * One credential per request: an explicit key, else the ambient session cookie. `address` is the
 * client address it was presented from (ADR-0053), kept with the credential so a connection's
 * later re-checks judge the address it opened from; absent, an organisation with an IP allowlist
 * refuses it.
 */
export type Credential = (
  | { kind: 'cookie'; token: string }
  | KeyCredential
  | InvalidCredential
  | StreamTokenCredential
  | WebDriverTokenCredential
  | OAuthTokenCredential
) & { address?: string };

/**
 * An agent's OAuth access token (ADR-0045), read only as a Bearer token on `/xenon/mcp`; anywhere
 * else, and in any other header, it is an invalid credential.
 */
export type OAuthTokenCredential = { kind: 'oauth_token'; token: string };

/** OAuth access tokens (`xoa_…`) and refresh tokens (`xor_…`), ADR-0045. */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'xoa_';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'xor_';

/** True for a string shaped like an OAuth access or refresh token: never an API key. */
export function isOAuthToken(value: string): boolean {
  return (
    value.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) || value.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)
  );
}

/** A signed stream token (ADR-0015) and the media path it was presented on. */
export type StreamTokenCredential = { kind: 'stream_token'; token: string; target: StreamTarget };
/** A WebDriver token (ADR-0030), read only on `/wd/hub`; anywhere else it is no credential. */
export type WebDriverTokenCredential = { kind: 'webdriver_token'; token: string };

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
 * The only paths where a signed stream token (`?token=`, ADR-0015) is a credential: what a
 * browser loads by itself and so cannot give a header (the stream viewer WebSocket), each with
 * the target a token must name to count there. Anchored at both ends and matched on the full raw path (before
 * any dot-segment or percent decoding), method GET only; anywhere else `?token=` is ignored. No
 * API key is ever read from a URL. Keep it in step with the dashboard's `streamTokenUrl`
 * (web/src/api.ts) and docs/spec/api-contracts.md.
 */
export const STREAM_TOKEN_PATHS: readonly { re: RegExp; target: StreamTarget['target'] }[] = [
  { re: /^\/xenon\/api\/v1\/devices\/([^/]+)\/screen$/, target: 'screen' },
];

// GET only: a HEAD goes through the same handlers, and the media paths need nothing else.
const STREAM_TOKEN_METHODS = new Set(['GET']);

/**
 * The request's full URL: Express strips a mount prefix from `req.url` (and keeps the original in
 * `originalUrl`); a raw upgrade request has only `url`.
 */
function fullUrl(req: http.IncomingMessage): string | undefined {
  return (req as { originalUrl?: string }).originalUrl ?? req.url;
}

/**
 * The `?token=` value and the target its path names, when this request is on a media path of
 * `STREAM_TOKEN_PATHS`; else null. The path is matched as the router sees it, raw and undecoded:
 * a normalised path (`URL` collapses `..`, `%2e%2e` and backslashes) could name a media path
 * while Express routes the request elsewhere.
 */
function queryToken(req: http.IncomingMessage): StreamTokenCredential | null {
  const method = (req.method ?? 'GET').toUpperCase();
  const url = fullUrl(req);
  if (!url || !STREAM_TOKEN_METHODS.has(method)) return null;
  // Paths only from the request itself, never a URL with its own host ('//evil/...').
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  const q = url.indexOf('?');
  if (q < 0) return null;
  const rawPath = url.slice(0, q);
  for (const { re, target } of STREAM_TOKEN_PATHS) {
    const m = re.exec(rawPath);
    if (!m) continue;
    let id: string;
    let token: string | null;
    try {
      id = decodeURIComponent(m[1]);
      token = new URLSearchParams(url.slice(q + 1).split('#')[0]).get('token');
    } catch {
      // A path or query that cannot be decoded carries no credential.
      return null;
    }
    return token ? { kind: 'stream_token', token, target: { target, id } } : null;
  }
  return null;
}

/**
 * Finds the credential on a request. An explicit credential wins over the ambient session cookie:
 * `X-Xenon-API-Key`, then Bearer, then the Basic password (the username is ignored), then a
 * stream token `?token=` on the media paths of `STREAM_TOKEN_PATHS` only; only a request carrying
 * none of them (not even a malformed one, which is an `InvalidCredential`) is
 * authenticated by the `xenon_session` cookie. The cookie is then not consulted at all, so a key
 * that fails is 401, never the cookie's user.
 */
export function extractCredential(req: http.IncomingMessage): Credential | null {
  const c = credentialOf(req);
  if (!c) return null;
  // No address (a request without a socket): left out, which a listed organisation refuses.
  const address = clientAddressOf(req);
  return address ? { ...c, address } : c;
}

function credentialOf(req: http.IncomingMessage): Credential | null {
  const key = extractKey(req);
  if (key?.kind === 'key' && key.key.startsWith(WEBDRIVER_TOKEN_PREFIX)) {
    // A WebDriver token stands in a URL's user info: it is good for `/wd/hub` and nothing else.
    return onWebDriverPath(req)
      ? { kind: 'webdriver_token', token: key.key }
      : { kind: 'invalid', source: key.source === 'header' ? 'header' : 'authorization' };
  }
  if (key?.kind === 'key' && isOAuthToken(key.key)) {
    // An agent's access token is good as a Bearer token on `/xenon/mcp` and nowhere else; a
    // refresh token is never a credential (it goes to the token endpoint, in a form body).
    if (
      key.source === 'bearer' &&
      key.key.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) &&
      onMcpPath(req)
    ) {
      return { kind: 'oauth_token', token: key.key };
    }
    return { kind: 'invalid', source: key.source === 'header' ? 'header' : 'authorization' };
  }
  if (key) return key;
  const cookie = cookieValue(headerValue((req.headers ?? {}).cookie), SESSION_COOKIE);
  return cookie ? { kind: 'cookie', token: cookie } : null;
}

/** `/wd/hub` itself or below it, as the router sees the raw path. */
function onWebDriverPath(req: http.IncomingMessage): boolean {
  const url = fullUrl(req) ?? '';
  const path = url.split('?')[0];
  return path === '/wd/hub' || path.startsWith('/wd/hub/');
}

/** `/xenon/mcp` itself or below it, as the router sees the raw path. */
function onMcpPath(req: http.IncomingMessage): boolean {
  const url = fullUrl(req) ?? '';
  const path = url.split('?')[0];
  return path === '/xenon/mcp' || path.startsWith('/xenon/mcp/');
}

function extractKey(
  req: http.IncomingMessage,
): KeyCredential | InvalidCredential | StreamTokenCredential | null {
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

  return queryToken(req);
}
