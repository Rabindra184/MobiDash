import type * as http from 'http';

export type KeyCredential = {
  kind: 'key';
  key: string;
  source: 'header' | 'bearer' | 'basic' | 'query' | 'handshake';
};

/**
 * A session cookie carries the key found beside it on the same request, if any, as `fallback`:
 * a cookie that no longer verifies (signed out, expired) then falls through to the key.
 */
export type Credential =
  | { kind: 'cookie'; token: string; fallback?: KeyCredential }
  | KeyCredential;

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
 * Finds the credential on a request. Order: session cookie, `X-Xenon-API-Key`, Bearer, Basic
 * password (the username is ignored), then `?apiKey=` only when `allowQuery` is set (for `<img>`
 * and `<video>` elements, which cannot send headers). A cookie keeps the first key as fallback.
 */
export function extractCredential(
  req: http.IncomingMessage,
  opts: { allowQuery?: boolean } = {},
): Credential | null {
  const headers = req.headers ?? {};
  const key = extractKey(req, opts);
  const cookie = cookieValue(headerValue(headers.cookie), SESSION_COOKIE);
  if (cookie)
    return key
      ? { kind: 'cookie', token: cookie, fallback: key }
      : { kind: 'cookie', token: cookie };
  return key;
}

function extractKey(
  req: http.IncomingMessage,
  opts: { allowQuery?: boolean },
): KeyCredential | null {
  const headers = req.headers ?? {};

  const apiKey = headerValue(headers['x-xenon-api-key']);
  if (apiKey) return { kind: 'key', key: apiKey, source: 'header' };

  const auth = headerValue(headers.authorization);
  if (auth) {
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (bearer) return { kind: 'key', key: bearer[1], source: 'bearer' };
    const basic = /^Basic\s+(\S+)\s*$/i.exec(auth);
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      const password = colon < 0 ? '' : decoded.slice(colon + 1);
      if (password) return { kind: 'key', key: password, source: 'basic' };
    }
  }

  if (opts.allowQuery && req.url) {
    let q: string | null = null;
    try {
      q = new URL(req.url, 'http://localhost').searchParams.get('apiKey');
    } catch {
      // A URL that cannot be parsed carries no query credential.
    }
    if (q) return { kind: 'key', key: q, source: 'query' };
  }
  return null;
}
