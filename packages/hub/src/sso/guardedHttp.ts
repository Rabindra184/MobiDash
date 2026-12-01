import http from 'http';
import https from 'https';
import net from 'net';
import { guardedLookup, refusedAddress } from '../webhooks/v1/outbound';

/**
 * HTTP to an identity provider an organisation admin named (ADR-0054): its discovery document,
 * token endpoint and signing keys. Guarded like a webhook (ADR-0028): the address connected to is
 * the one checked (DNS rebinding included), loopback and private networks are refused unless the
 * Hub sets `XENON_SSO_ALLOW_PRIVATE=1` (a Keycloak on the LAN), redirects are never followed, proxy
 * settings are never read, answers are capped in size and one deadline covers everything. An
 * admin must not be able to make the Hub probe its own network through a "provider".
 */

export class IdpHttpError extends Error {
  constructor(
    /** `bad_url`, `refused_address`, `timeout`, `network`, `too_large`, `http` or `unreadable`. */
    readonly code: string,
    readonly status: number | null = null,
  ) {
    super(code);
  }
}

const MAX_BYTES = 1024 * 1024;
export const IDP_TIMEOUT_MS = 10_000;

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

/**
 * Why an issuer or endpoint URL cannot be used, or null. `https:` always; plain `http:` only to a
 * loopback host and only when private addresses are allowed (development against a local IdP).
 * Never user info, a fragment, or (for an issuer) a query.
 */
export function idpUrlProblem(
  raw: unknown,
  allowPrivate: boolean,
  isIssuer = false,
): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return 'is not a URL';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'is not a URL';
  }
  if (url.protocol !== 'https:') {
    if (!(url.protocol === 'http:' && allowPrivate && isLoopbackHost(url.hostname))) {
      return 'must be https';
    }
  }
  if (url.username || url.password || url.hash || (isIssuer && url.search)) {
    return 'must have no user name, password, fragment or query';
  }
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && refusedAddress(literal, allowPrivate)) {
    return 'points at a private or local address (allowed with XENON_SSO_ALLOW_PRIVATE=1)';
  }
  return null;
}

export interface IdpRequest {
  url: string;
  method: 'GET' | 'POST';
  /** A form body (`application/x-www-form-urlencoded`), for the token endpoint. */
  form?: URLSearchParams;
  /** An `Authorization` header (the token endpoint's client authentication); a secret. */
  authorization?: string;
  allowPrivate: boolean;
  timeoutMs?: number;
}

/** One request; the parsed JSON answer of a 2xx, else an `IdpHttpError` (never the body text). */
export function idpJson(req: IdpRequest): Promise<any> {
  return new Promise((resolve, reject) => {
    if (idpUrlProblem(req.url, req.allowPrivate)) {
      reject(new IdpHttpError('bad_url'));
      return;
    }
    const url = new URL(req.url);
    const body = req.form ? req.form.toString() : undefined;
    const module = url.protocol === 'https:' ? https : http;
    let settled = false;
    let request: http.ClientRequest | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const fail = (err: IdpHttpError) => finish(() => reject(err));
    const deadline = setTimeout(() => {
      request?.destroy(Object.assign(new Error('deadline'), { code: 'EXENON_TIMEOUT' }));
    }, req.timeoutMs ?? IDP_TIMEOUT_MS);
    deadline.unref?.();
    const codeOf = (err: any) =>
      err?.code === 'EXENON_REFUSED_ADDRESS'
        ? 'refused_address'
        : err?.code === 'EXENON_TIMEOUT'
          ? 'timeout'
          : 'network';
    try {
      request = module.request(url, {
        method: req.method,
        headers: {
          Accept: 'application/json',
          ...(req.authorization ? { Authorization: req.authorization } : {}),
          ...(body !== undefined
            ? {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': String(Buffer.byteLength(body)),
              }
            : {}),
        },
        lookup: guardedLookup(req.allowPrivate),
        agent: false,
      });
    } catch (err) {
      fail(new IdpHttpError(codeOf(err)));
      return;
    }
    request.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let read = 0;
      res.on('data', (c: Buffer) => {
        read += c.length;
        if (read > MAX_BYTES) {
          fail(new IdpHttpError('too_large', status));
          res.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        // A redirect is a failure, never followed; an error body may echo the code: not read.
        if (status < 200 || status >= 300) return fail(new IdpHttpError('http', status));
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(() => resolve(parsed));
        } catch {
          fail(new IdpHttpError('unreadable', status));
        }
      });
      res.on('error', (err) => fail(new IdpHttpError(codeOf(err))));
    });
    request.on('error', (err) => fail(new IdpHttpError(codeOf(err))));
    request.end(body);
  });
}
