import type * as http from 'http';

export type KeyCredential = {
  kind: 'key';
  key: string;
  source: 'header' | 'bearer' | 'basic' | 'query' | 'handshake';
};

/** One credential per request: an explicit key, else the ambient session cookie. */
export type Credential = { kind: 'cookie'; token: string } | KeyCredential;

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
 * Finds the credential on a request. An explicit credential wins over the ambient session cookie:
 * `X-Xenon-API-Key`, then Bearer, then the Basic password (the username is ignored), then
 * `?apiKey=` only when `allowQuery` is set (for `<img>` and `<video>` elements, which cannot send
 * headers); only a request carrying none of them is authenticated by the `xenon_session` cookie.
 * The cookie is then not consulted at all, so a key that fails is 401, never the cookie's user.
 */
export function extractCredential(
  req: http.IncomingMessage,
  opts: { allowQuery?: boolean } = {},
): Credential | null {
  const key = extractKey(req, opts);
  if (key) return key;
  const cookie = cookieValue(headerValue((req.headers ?? {}).cookie), SESSION_COOKIE);
  return cookie ? { kind: 'cookie', token: cookie } : null;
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
