import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon/core';
import type { LoginRateLimiter } from '../auth/LoginRateLimiter';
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
  /** The sign-in limiter, the very instance `/login` uses. */
  limiter: Pick<LoginRateLimiter, 'check' | 'recordFailure' | 'recordSuccess'>;
}

const deniedUrl = (reason: DeniedReason) => `/xenon/#/sso-denied?reason=${reason}`;

/**
 * The public sign-in routes: `GET /sso/options`, `/sso/start` and `/sso/callback`. Mount before the
 * authentication guard, next to `/login` (which is why they need no CSRF header either: they are
 * navigations, bound to the starting browser by the binding cookie). `start` and `callback` draw on
 * the sign-in limiter, keyed by client address, and only an attempt that did not sign anyone in
 * counts against it.
 */
export function makeSsoPublicRouter({ config, login, publicUrl, limiter }: SsoPublicDeps): Router {
  const router = Router();
  const key = (req: Request) => `sso:${clientIp(req)}`;

  /** Answers 429 and returns false when this address has failed too often. */
  const admit = (req: Request, res: Response): boolean => {
    const gate = limiter.check(key(req), clientIp(req));
    if (gate.allowed) return true;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
    res.status(429).json({ error: 'Too many sign-in attempts; try again later' });
    return false;
  };
  const failed = (req: Request) => limiter.recordFailure(key(req), clientIp(req));

  router.get('/sso/options', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const slug = str(req.query.org);
      const found = slug && slug.length <= 200 ? await config.findByOrgSlug(slug) : null;
      // An unknown organisation and one without SSO answer alike.
      res.json({ enabled: !!found && found.config.enabled && isSecurePublicUrl(publicUrl) });
    } catch (err) {
      log.error(`sso options failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  router.get('/sso/start', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!admit(req, res)) return;
    try {
      const started = await login.start({
        orgSlug: str(req.query.org) ?? '',
        loginHint: str(req.query.login_hint),
      });
      setBindingCookie(req, res, started);
      res.redirect(302, started.redirectUrl);
    } catch (err) {
      if (err instanceof SsoDenied) {
        failed(req);
        res.redirect(302, deniedUrl(err.reason));
        return;
      }
      log.error(`sso start failed: ${(err as Error).message}`);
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
        limiter.recordSuccess(key(req), clientIp(req));
        // The same cookie `POST /login` sets; the page learns its CSRF token from `/me`.
        res.cookie(SESSION_COOKIE, outcome.token, {
          ...cookieOptions(req),
          expires: outcome.expiresAt,
        });
        res.redirect(302, '/xenon/');
      } else if (outcome.kind === 'test') {
        const claims = outcome.claimNames.map(encodeURIComponent).join(',');
        res.redirect(302, `/xenon/#/sso-test?role=${outcome.role ?? 'none'}&claims=${claims}`);
      } else {
        failed(req);
        res.redirect(302, deniedUrl(outcome.reason));
      }
    } catch (err) {
      log.error(`sso callback failed: ${(err as Error).message}`);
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
 *   GET    /sso/config           the settings, or 404 before any are saved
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
    log.error(`${what} failed: ${(err as Error).message}`);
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
      if (!view) throw new SsoConfigError('not_configured');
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
