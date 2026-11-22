import type * as http from 'http';

/**
 * Whether a cookie-authenticated upgrade (stream viewer WebSocket, Socket.io handshake) comes from
 * an origin allowed to use the session: the Hub's own, or one listed in XENON_ALLOWED_ORIGINS.
 *
 * The Hub's own origin is judged by the host alone (`Host`, or `X-Forwarded-Host` when
 * `trustProxy` is on), over either scheme, so a TLS-terminating proxy in front does not make the
 * browser's `https://` origin look foreign. Allowed origins match exactly.
 *
 * Browsers always send `Origin` on a WebSocket handshake, so a missing one is refused unless
 * `allowMissing` is set (Socket.io's polling transport: a same-origin GET carries no Origin).
 */
export function originAllowed(
  req: Pick<http.IncomingMessage, 'headers'>,
  allowedOrigins: readonly string[],
  opts: { allowMissing?: boolean; trustProxy?: boolean } = {},
): boolean {
  const raw = req.headers?.origin;
  const origin = Array.isArray(raw) ? raw[0] : raw;
  if (origin === undefined || origin === '') return opts.allowMissing === true;
  if (allowedOrigins.includes(origin)) return true;
  // Behind a trusted proxy the browser saw X-Forwarded-Host (the nearest hop's, the last entry).
  const forwarded = opts.trustProxy ? req.headers?.['x-forwarded-host'] : undefined;
  const forwardedHost = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
    ?.split(',')
    .pop()
    ?.trim();
  const hostHeader = req.headers?.host;
  const host = forwardedHost || (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader);
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    // Parsing the Host under the origin's scheme drops a default port the same way.
    const own = new URL(`${parsed.protocol}//${host}`);
    return parsed.host === own.host && own.pathname === '/' && !own.username;
  } catch {
    return false;
  }
}
