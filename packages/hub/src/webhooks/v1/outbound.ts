import { createHmac } from 'crypto';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

/**
 * One webhook POST, guarded (ADR-0028). The address checked is the one connected to: names are
 * resolved through a lookup that drops refused addresses, so a name that later resolves to the
 * Hub's own network (DNS rebinding) is refused at the moment it would be used, and an IP-literal
 * host, which Node never looks up, is checked before the request. Redirects are never followed
 * and proxy settings are never read (Node's `http` does neither). One deadline covers lookup,
 * connect, TLS and the response; the response body is read up to a cap and thrown away.
 *
 * A webhook URL is a bearer secret (a Slack URL is its own credential), so nothing here logs or
 * returns it, and failures are codes, never messages that could quote it.
 */

/** Never reachable, whatever the configuration: cloud metadata, link-local, unspecified, multicast. */
const ALWAYS_REFUSED = new net.BlockList();
ALWAYS_REFUSED.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS_REFUSED.addSubnet('169.254.0.0', 16, 'ipv4');
ALWAYS_REFUSED.addSubnet('224.0.0.0', 4, 'ipv4');
ALWAYS_REFUSED.addSubnet('240.0.0.0', 4, 'ipv4');
ALWAYS_REFUSED.addAddress('100.100.100.200', 'ipv4');
ALWAYS_REFUSED.addAddress('::', 'ipv6');
ALWAYS_REFUSED.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_REFUSED.addSubnet('ff00::', 8, 'ipv6');
ALWAYS_REFUSED.addAddress('fd00:ec2::254', 'ipv6');

/** The Hub's own machine and private networks: refused unless XENON_WEBHOOK_ALLOW_PRIVATE. */
const PRIVATE = new net.BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

/** Why an address may not be connected to, or null when it may. */
export function refusedAddress(address: string, allowPrivate: boolean): string | null {
  let ip = address.replace(/^\[|\]$/g, '');
  // An IPv4 address written as IPv6 (`::ffff:127.0.0.1`) is checked as the IPv4 address it is.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1];
  const family = net.isIP(ip);
  if (family === 0) return 'not_an_address';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  // Any other IPv4-in-IPv6 spelling (hex) is refused rather than decoded.
  if (type === 'ipv6' && /^::ffff:/i.test(ip)) return 'refused_address';
  if (ALWAYS_REFUSED.check(ip, type)) return 'refused_address';
  if (!allowPrivate && PRIVATE.check(ip, type)) return 'refused_address';
  return null;
}

class RefusedAddressError extends Error {
  readonly code = 'EXENON_REFUSED_ADDRESS';
}

/** `dns.lookup` that only ever answers with addresses the Hub may connect to. */
export function guardedLookup(allowPrivate: boolean): net.LookupFunction {
  return ((hostname: string, options: any, callback: any) => {
    const opts = typeof options === 'object' && options !== null ? options : {};
    dns.lookup(hostname, { ...opts, all: true }, (err, found) => {
      if (err) return callback(err);
      const allowed = (found as unknown as dns.LookupAddress[]).filter(
        (a) => refusedAddress(a.address, allowPrivate) === null,
      );
      if (allowed.length === 0) return callback(new RefusedAddressError('refused address'));
      if (opts.all) return callback(null, allowed);
      return callback(null, allowed[0].address, allowed[0].family);
    });
  }) as net.LookupFunction;
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, as the receiver recomputes it. */
export function signatureOf(secret: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export interface OutboundRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

export interface OutboundResult {
  ok: boolean;
  /** The HTTP status, when one came back. */
  status: number | null;
  /** A code: `timeout`, `refused_address`, `dns`, `connect`, `tls`, `network`, `http_<status>`. */
  error: string | null;
  /** Whether trying again later could help. */
  retryable: boolean;
  durationMs: number;
}

export interface OutboundOptions {
  allowPrivate: boolean;
  /** Everything from lookup to the end of the response (10 s, as in the plugin). */
  timeoutMs?: number;
  /** Response bytes read before the rest is dropped. */
  maxResponseBytes?: number;
  /** Aborts the request (a Hub shutting down). */
  signal?: AbortSignal;
}

const RETRYABLE_STATUS = new Set([408, 425, 429]);

function codeOf(err: any): { error: string; retryable: boolean } {
  const code = String(err?.code ?? '');
  if (code === 'EXENON_REFUSED_ADDRESS') return { error: 'refused_address', retryable: false };
  if (code === 'EXENON_TIMEOUT') return { error: 'timeout', retryable: true };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { error: 'dns', retryable: true };
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) {
    return { error: 'connect', retryable: true };
  }
  if (/CERT|SSL|TLS|SELF_SIGNED/.test(code)) return { error: 'tls', retryable: false };
  return { error: 'network', retryable: true };
}

/** Problems with a URL itself, found without touching the network. Null when it may be used. */
export function urlProblem(raw: string, allowPrivate: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must be http or https';
  if (!url.hostname) return 'has no host';
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && refusedAddress(literal, allowPrivate)) {
    return allowPrivate
      ? 'points at an address no webhook may reach'
      : 'points at a private or local address (XENON_WEBHOOK_ALLOW_PRIVATE allows it)';
  }
  return null;
}

/** POST once. Never throws: every outcome is a result. */
export function postOnce(req: OutboundRequest, options: OutboundOptions): Promise<OutboundResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxResponseBytes ?? 64 * 1024;
  const done = (r: Omit<OutboundResult, 'durationMs'>): OutboundResult => ({
    ...r,
    durationMs: Date.now() - started,
  });
  return new Promise((resolve) => {
    let settled = false;
    let abortListener: () => void = () => undefined;
    const finish = (r: OutboundResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', abortListener);
      resolve(r);
    };
    const problem = urlProblem(req.url, options.allowPrivate);
    if (problem) {
      const refused = problem.startsWith('points at');
      resolve(
        done({
          ok: false,
          status: null,
          error: refused ? 'refused_address' : 'bad_url',
          retryable: false,
        }),
      );
      return;
    }
    const url = new URL(req.url);
    const module = url.protocol === 'https:' ? https : http;
    let request: http.ClientRequest;
    const deadline = setTimeout(() => {
      const err: any = new Error('deadline');
      err.code = 'EXENON_TIMEOUT';
      request?.destroy(err);
    }, timeoutMs);
    deadline.unref?.();
    try {
      request = module.request(url, {
        method: 'POST',
        headers: { ...req.headers, 'Content-Length': String(Buffer.byteLength(req.body)) },
        lookup: guardedLookup(options.allowPrivate),
        // A fresh connection each time: nothing is reused across endpoints or organisations.
        agent: false,
      });
    } catch (err) {
      finish(done({ ok: false, status: null, ...codeOf(err) }));
      return;
    }
    request.on('response', (res) => {
      const status = res.statusCode ?? 0;
      let read = 0;
      const answer = () => {
        const ok = status >= 200 && status < 300;
        finish(
          done({
            ok,
            status,
            error: ok ? null : `http_${status}`,
            retryable: !ok && (status >= 500 || RETRYABLE_STATUS.has(status)),
          }),
        );
      };
      res.on('data', (chunk: Buffer) => {
        read += chunk.length;
        if (read > maxBytes) {
          answer();
          res.destroy();
        }
      });
      res.on('end', answer);
      res.on('error', answer);
      res.on('close', answer);
    });
    request.on('error', (err) => finish(done({ ok: false, status: null, ...codeOf(err) })));
    abortListener = () =>
      request.destroy(Object.assign(new Error('aborted'), { code: 'EXENON_ABORTED' }));
    if (options.signal?.aborted) abortListener();
    else options.signal?.addEventListener('abort', abortListener, { once: true });
    request.end(req.body);
  });
}
