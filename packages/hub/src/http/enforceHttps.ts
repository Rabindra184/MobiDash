import type { Request, RequestHandler } from 'express';

/** `app.set(...)` key the cookie decision reads: the public URL is https (one shared decision). */
export const PUBLIC_HTTPS_SETTING = 'xenon public https';

export function hstsHeader(): string {
  return 'max-age=31536000; includeSubDomains';
}

export function publicUrlIsHttps(publicUrl: string | null | undefined): boolean {
  return typeof publicUrl === 'string' && /^https:\/\//i.test(publicUrl.trim());
}

/**
 * What the Hub has seen of its proxy: whether any request carried `X-Forwarded-Proto`. With trust
 * proxy on and an https public URL, a proxy that never sends it would make every request look
 * plain, so the Hub says so (log once, and `lab/health`).
 */
export class ProxyWatch {
  private seenForwardedProto = false;
  private requests = 0;

  constructor(readonly expectsForwardedProto: boolean) {}

  observe(req: Request): boolean {
    this.requests += 1;
    if (req.headers['x-forwarded-proto']) this.seenForwardedProto = true;
    return this.seenForwardedProto;
  }

  get missingForwardedProto(): boolean {
    return this.expectsForwardedProto && this.requests > 0 && !this.seenForwardedProto;
  }

  status(): {
    expectsForwardedProto: boolean;
    forwardedProtoSeen: boolean;
    warning: string | null;
  } {
    return {
      expectsForwardedProto: this.expectsForwardedProto,
      forwardedProtoSeen: this.seenForwardedProto,
      warning: this.missingForwardedProto
        ? 'No request has carried X-Forwarded-Proto although XENON_TRUST_PROXY is on: the proxy ' +
          'must send it, or every request looks like plain HTTP.'
        : null,
    };
  }
}

/**
 * Paths the Hub's own HTTPS enforcement leaves alone: probes, the WebDriver endpoint, MCP and the
 * Node channels (their own TLS model). Anchored: `/xenon/healthz` and `/wd/hubx` are not excluded.
 */
export const HTTPS_EXCLUDE: RegExp[] = [
  /^\/xenon\/health(\/|$)/,
  /^\/wd\/hub(\/|$)/,
  /^\/xenon\/mcp(\/|$)/,
  /^\/ws\/nodes(\/|$)/,
];

/**
 * The request target to carry to the public origin. Only an origin-form path (one leading `/`, not
 * `//` or `/\\`, no control characters) is kept; anything else (`@evil.com`, absolute-form) goes to
 * the root, so the Location can never leave the public origin.
 */
export function safeTarget(target: string): string {
  if (
    !target.startsWith('/') ||
    /^\/[/\\]/.test(target) ||
    [...target].some((ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f)
  ) {
    return '/';
  }
  return target;
}

export interface EnforceHttpsOptions {
  publicUrl: string | null;
  trustProxy: boolean;
  /** Paths left alone (health, WebDriver, MCP, Node channels): no redirect, refusal or HSTS. */
  exclude: RegExp[];
  watch?: ProxyWatch;
  warn?: (message: string) => void;
}

/**
 * Plain HTTP is acted on only when the public URL is https AND a proxy is trusted (otherwise
 * req.secure cannot tell a proxied request from a plain one). Then GET/HEAD are redirected (308) to
 * the public origin, built from the public URL, never from request headers; every other method is
 * refused with 403 and never handled. HTTPS requests get HSTS.
 */
export function enforceHttps(opts: EnforceHttpsOptions): RequestHandler {
  const https = publicUrlIsHttps(opts.publicUrl);
  const active = https && opts.trustProxy;
  const origin = https ? new URL(opts.publicUrl!.trim()).origin : '';
  const warn = opts.warn ?? (() => {});
  let warnedMissing = false;
  if (https && !opts.trustProxy) {
    warn(
      'XENON_PUBLIC_URL is https but XENON_TRUST_PROXY is off: plain-HTTP refusal and HSTS are ' +
        'inactive (a TLS-terminating proxy would otherwise look like plain HTTP). Set ' +
        'XENON_TRUST_PROXY=1 behind a proxy that sends X-Forwarded-Proto.',
    );
  }
  return (req, res, next) => {
    if (!https) return next();
    const excluded = opts.exclude.some((re) => re.test(req.path));
    if (active && !excluded && opts.watch && !opts.watch.observe(req) && !warnedMissing) {
      warnedMissing = true;
      warn(
        'XENON_TRUST_PROXY is on but no request has carried X-Forwarded-Proto yet: the proxy ' +
          'must send it, or every request looks like plain HTTP.',
      );
    }
    if (excluded) return next();
    if (req.secure) {
      res.setHeader('Strict-Transport-Security', hstsHeader());
      return next();
    }
    if (!active) return next();
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.redirect(308, origin + safeTarget(req.originalUrl));
      return;
    }
    res.status(403).json({
      error: 'https_required',
      message: 'This Hub only accepts HTTPS. Use ' + origin + '.',
    });
  };
}
