import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { LoginRateLimiter } from '../auth/LoginRateLimiter';
import { SlidingWindowLimiter } from '../auth/SlidingWindowLimiter';
import { requirePermission } from '../auth/middleware';
import { SESSION_COOKIE } from '../auth/credentials';
import { cookieIsSecure, cookieOptions, clientIp } from './auth.router';
import {
  SsoConfigError,
  isSecurePublicUrl,
  type SsoConfigInput,
  type SsoConfigService,
} from '../sso/SsoConfigService';
import {
  SSO_BIND_COOKIE,
  SsoDenied,
  type DeniedReason,
  type SsoLoginService,
  type SsoStart,
} from '../sso/SsoLoginService';

const log = createLogger('SsoRouter');

/** Only the callback needs the binding cookie, so it travels nowhere else. */
const BIND_COOKIE_PATH = '/xenon/api/v1/auth/sso';

const ERROR_STATUS: Record<SsoConfigError['code'], number> = {
  bad_input: 400,
  bad_tenant: 400,
  bad_issuer: 400,
  discovery_failed: 400,
  not_configured: 404,
  not_https: 409,
  tenant_taken: 409,
  not_tested: 409,
  no_break_glass: 409,
  secrets_unavailable: 503,
};

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function setBindingCookie(req: Request, res: Response, start: SsoStart): void {
  res.cookie(start.bindingCookie.name, start.bindingCookie.value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieIsSecure(req),
    path: BIND_COOKIE_PATH,
    maxAge: start.bindingCookie.maxAgeS * 1000,
  });
}

function clearBindingCookie(req: Request, res: Response): void {
  res.clearCookie(SSO_BIND_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieIsSecure(req),
    path: BIND_COOKIE_PATH,
  });
}

export interface SsoPublicDeps {
  config: SsoConfigService;
  login: SsoLoginService;
  publicUrl: string | null;
  /** The SSO routes' own limiter (not `/login`'s: an SSO probe must not lock out password sign-in). */
  limiter?: Pick<LoginRateLimiter, 'check' | 'recordFailure'>;
  /** Bounds starts per address (each writes a state row); 60 a minute by default. */
  startWindow?: Pick<SlidingWindowLimiter, 'take'>;
}

const STARTS_PER_MINUTE = 60;

const deniedUrl = (reason: DeniedReason) => `/xenon/#/sso-denied?reason=${reason}`;

/**
 * The public sign-in routes: `GET /sso/options`, `/sso/start` and `/sso/callback`. Mount before the
 * authentication guard, next to `/login` (which is why they need no CSRF header either: they are
 * navigations, bound to the starting browser by the binding cookie). `start` and `callback` draw on
 * a limiter of their own, keyed by client address, so probing SSO never delays password sign-in.
 * It counts only what looks like probing: a start for an unknown organisation or one without SSO,
 * a callback whose state was never started, and a crash. People signing in (an office behind one
 * address), cancelling or lacking a role are never counted. Starts, which each write a state row,
 * are bounded separately: at most 60 a minute per address. A limited navigation goes to the
 * denied page (with `Retry-After`), never to a raw JSON 429.
 */
export function makeSsoPublicRouter({
  config,
  login,
  publicUrl,
  limiter: limiterDep,
  startWindow: startWindowDep,
}: SsoPublicDeps): Router {
  const router = Router();
  const limiter = limiterDep ?? new LoginRateLimiter({ emailLimit: 20 });
  const startWindow =
    startWindowDep ?? new SlidingWindowLimiter({ limit: STARTS_PER_MINUTE, windowMs: 60_000 });
  const key = (req: Request) => `sso:${clientIp(req)}`;

  const limited = (res: Response, retryAfterMs: number) => {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    res.redirect(302, deniedUrl('unavailable'));
  };
  /** Sends the browser to the denied page and returns false when this address failed too often. */
  const admit = (req: Request, res: Response): boolean => {
    const gate = limiter.check(key(req), clientIp(req));
    if (gate.allowed) return true;
    limited(res, gate.retryAfterMs);
    return false;
  };
  const failed = (req: Request) => limiter.recordFailure(key(req), clientIp(req));

  router.get('/sso/options', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const slug = str(req.query.org);
      const found = slug && slug.length <= 200 ? await config.findByOrgSlug(slug) : null;
      // An unknown organisation and one without SSO answer alike.
      const enabled = !!found && found.config.enabled && isSecurePublicUrl(publicUrl);
      if (!enabled) {
        res.json({ enabled: false });
        return;
      }
      // What the button says: Microsoft for Entra, the admin's name for a generic provider.
      const c = found!.config;
      res.json({
        enabled: true,
        provider: c.provider === 'oidc' ? 'oidc' : 'entra',
        label: c.provider === 'oidc' ? (c.displayName ?? 'single sign-on') : 'Microsoft',
      });
    } catch (err) {
      log.error(`sso options failed: ${(err as Error).name}`);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  router.get('/sso/start', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!admit(req, res)) return;
    const window = startWindow.take(key(req));
    if (!window.allowed) {
      limited(res, window.retryAfterMs);
      return;
    }
    try {
      const started = await login.start({
        orgSlug: str(req.query.org) ?? '',
        loginHint: str(req.query.login_hint),
      });
      setBindingCookie(req, res, started);
      res.redirect(302, started.redirectUrl);
    } catch (err) {
      // An organisation that does not exist or has no SSO: what a probe asks for. The Hub's own
      // configuration saying no (a public URL that is not https) is not the visitor's doing.
      if (!(err instanceof SsoDenied) || err.probe) failed(req);
      if (err instanceof SsoDenied) {
        res.redirect(302, deniedUrl(err.reason));
        return;
      }
      log.error(`sso start failed: ${(err as Error).name}`);
      res.redirect(302, deniedUrl('unavailable'));
    }
  });

  router.get('/sso/callback', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!admit(req, res)) return;
    try {
      const outcome = await login.finish({
        state: str(req.query.state),
        code: str(req.query.code),
        error: str(req.query.error),
        bindingCookie: readCookie(req, SSO_BIND_COOKIE),
        ip: clientIp(req),
        userAgent: str(req.headers['user-agent']),
      });
      clearBindingCookie(req, res);
      if (outcome.kind === 'session') {
        // The same cookie `POST /login` sets; the page learns its CSRF token from `/me`.
        res.cookie(SESSION_COOKIE, outcome.token, {
          ...cookieOptions(req),
          expires: outcome.expiresAt,
        });
        res.redirect(302, '/xenon/');
      } else if (outcome.kind === 'test') {
        const claims = outcome.claimNames.map(encodeURIComponent).join(',');
        res.redirect(
          302,
          `/xenon/#/sso-test?role=${outcome.role ?? 'none'}&email=${outcome.email}&claims=${claims}`,
        );
      } else {
        // Only probing counts (a state nobody started); a person who cancelled or lacks a role
        // is not an attacker.
        if (outcome.reason === 'bad_state') failed(req);
        res.redirect(302, deniedUrl(outcome.reason));
      }
    } catch (err) {
      log.error(`sso callback failed: ${(err as Error).name}`);
      failed(req);
      clearBindingCookie(req, res);
      res.redirect(302, deniedUrl('unavailable'));
    }
  });

  return router;
}

/**
 * The organisation's SSO settings, mounted behind the authentication guard and the CSRF guard at
 * `/xenon/api/v1/auth`. All need `sso:manage` (org admins). The client secret is never returned.
 *
 *   GET    /sso/config           the settings, or 404 before any are saved (with redirectUri)
 *   PUT    /sso/config           save (a secret is sent only when it changes)
 *   POST   /sso/config/enable    409 until a test sign-in succeeded
 *   POST   /sso/config/disable
 *   POST   /sso/config/test      `{ redirectUrl }` to open; the binding cookie is set on the answer
 */
export function makeSsoAdminRouter(config: SsoConfigService, login: SsoLoginService): Router {
  const router = Router();
  const manage = requirePermission('sso:manage');

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof SsoConfigError) {
      res.status(ERROR_STATUS[err.code] ?? 400).json({ error: err.code });
      return;
    }
    if (err instanceof SsoDenied) {
      // A test needs the admin's own browser session, which a key does not have.
      res.status(err.reason === 'bad_state' ? 403 : 409).json({ error: err.reason });
      return;
    }
    log.error(`${what} failed: ${(err as Error).name}`);
    res.status(500).json({ error: 'internal' });
  };
  const handler =
    (what: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    (req, res) => {
      fn(req, res).catch((err) => fail(res, err, what));
    };

  router.get(
    '/sso/config',
    manage,
    handler('read SSO settings', async (req, res) => {
      const view = await config.get(req.principal!.orgId);
      // Before the first save the page still shows the address to register in Entra.
      if (!view) {
        res.status(404).json({ error: 'not_configured', redirectUri: config.redirectUri() });
        return;
      }
      res.json(view);
    }),
  );

  router.put(
    '/sso/config',
    manage,
    handler('save SSO settings', async (req, res) => {
      res.json(
        await config.save(req.principal!.orgId, req.principal!, (req.body ?? {}) as SsoConfigInput),
      );
    }),
  );

  router.post(
    '/sso/config/enable',
    manage,
    handler('enable SSO', async (req, res) => {
      await config.enable(req.principal!.orgId, req.principal!);
      res.json(await config.get(req.principal!.orgId));
    }),
  );

  router.post(
    '/sso/config/disable',
    manage,
    handler('disable SSO', async (req, res) => {
      await config.disable(req.principal!.orgId, req.principal!);
      res.json(await config.get(req.principal!.orgId));
    }),
  );

  router.post(
    '/sso/config/test',
    manage,
    handler('start an SSO test', async (req, res) => {
      const p = req.principal!;
      if (!p.sessionId) throw new SsoDenied('bad_state');
      const started = await login.startTest({ orgId: p.orgId, sessionId: p.sessionId });
      setBindingCookie(req, res, started);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ redirectUrl: started.redirectUrl });
    }),
  );

  return router;
}
