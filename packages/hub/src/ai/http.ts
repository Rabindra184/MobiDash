import http from 'http';
import https from 'https';
import net from 'net';
import { guardedLookup, refusedAddress } from '../webhooks/v1/outbound';

/**
 * One JSON POST to an AI provider the organisation named (docs/adr/0043), guarded like a webhook:
 * the address connected to is the one checked (DNS rebinding included), redirects are never
 * followed, proxy settings are never read, and one deadline covers everything. Loopback and
 * private networks, where an Ollama usually is, are refused unless `allowPrivate` (the Hub's
 * `XENON_AI_ALLOW_PRIVATE`): an organisation admin must not be able to make the Hub probe its own
 * network and read the answer back as an "analysis".
 */

export class AiHttpError extends Error {
  constructor(
    /** `timeout`, `refused_address`, `dns`, `connect`, `tls`, `network`, `bad_url`, `too_large` or `http`. */
    readonly code: string,
    readonly status: number | null = null,
    /** The provider's own words for a failed call, trimmed; never the request. */
    readonly detail = '',
  ) {
    super(status ? `http ${status}` : code);
  }
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface JsonPost {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  allowPrivate: boolean;
  signal?: AbortSignal;
}

/** Why a base URL cannot be used before any request is made, or null. */
export function baseUrlProblem(raw: string, allowPrivate: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must be http or https';
  if (url.username || url.password || url.search || url.hash) {
    return 'must have no user name, password, query or fragment';
  }
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && refusedAddress(literal, allowPrivate)) {
    return allowPrivate
      ? 'points at an address no provider may be at'
      : 'points at a private or local address (the Hub allows these with XENON_AI_ALLOW_PRIVATE=1)';
  }
  return null;
}

function codeOf(err: any): string {
  const code = String(err?.code ?? '');
  if (code === 'EXENON_REFUSED_ADDRESS') return 'refused_address';
  if (code === 'EXENON_TIMEOUT') return 'timeout';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) {
    return 'connect';
  }
  if (/CERT|SSL|TLS|SELF_SIGNED/.test(code)) return 'tls';
  return 'network';
}

/** POSTs JSON and returns the parsed JSON answer; every failure is an `AiHttpError`. */
export function postJson(req: JsonPost): Promise<any> {
  return new Promise((resolve, reject) => {
    const problem = baseUrlProblem(req.url.replace(/[?#].*$/, ''), req.allowPrivate);
    if (problem) {
      reject(new AiHttpError(problem.startsWith('points at') ? 'refused_address' : 'bad_url'));
      return;
    }
    const url = new URL(req.url);
    const body = JSON.stringify(req.body);
    const module = url.protocol === 'https:' ? https : http;
    let settled = false;
    let request: http.ClientRequest | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      req.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const fail = (err: AiHttpError) => finish(() => reject(err));
    const deadline = setTimeout(() => {
      const err: any = new Error('deadline');
      err.code = 'EXENON_TIMEOUT';
      request?.destroy(err);
    }, req.timeoutMs);
    deadline.unref?.();
    const onAbort = () => request?.destroy(Object.assign(new Error('aborted'), { code: 'EABORT' }));
    req.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      request = module.request(url, {
        method: 'POST',
        headers: {
          ...req.headers,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        },
        lookup: guardedLookup(req.allowPrivate),
        agent: false,
      });
    } catch (err) {
      fail(new AiHttpError(codeOf(err)));
      return;
    }
    request.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let read = 0;
      res.on('data', (c: Buffer) => {
        read += c.length;
        if (read > MAX_RESPONSE_BYTES) {
          fail(new AiHttpError('too_large', status));
          res.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (status < 200 || status >= 300) {
          // The provider's error message is what lets a person fix a wrong model name.
          let detail = '';
          try {
            const j = JSON.parse(text);
            detail = String(j?.error?.message ?? j?.error ?? j?.message ?? '');
          } catch {
            detail = '';
          }
          fail(new AiHttpError('http', status, detail.slice(0, 300)));
          return;
        }
        try {
          finish(() => resolve(JSON.parse(text)));
        } catch {
          fail(new AiHttpError('unreadable', status));
        }
      });
      res.on('error', (err) => fail(new AiHttpError(codeOf(err))));
    });
    request.on('error', (err) => fail(new AiHttpError(codeOf(err))));
    request.end(body);
  });
}
