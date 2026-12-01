import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon/core';
import { SecretsError } from '../ai/secrets';
import type { LoginRateLimiter } from '../auth/LoginRateLimiter';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import { requirePermission } from '../auth/middleware';
import { MfaStateError, MfaUnavailableError, type MfaService } from '../auth/MfaService';
import { verifyPassword } from '../auth/passwords';
import type { Principal } from '../auth/principal';
import {
  SecuritySettingsError,
  type SecuritySettingsService,
} from '../auth/SecuritySettingsService';
import type { UserSessionService } from '../auth/UserSessionService';
import { clientIp } from './auth.router';

const log = createLogger('MfaRouter');

function wrap(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err: Error) => {
      if (res.headersSent) return next(err);
      if (err instanceof MfaStateError) {
        res.status(409).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof SecuritySettingsError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof MfaUnavailableError || err instanceof SecretsError) {
        res.status(503).json({ error: 'mfa_unavailable', message: err.message });
        return;
      }
      // The route pattern only: never the body (codes, passwords) or the concrete path.
      log.error(`${req.method} ${req.baseUrl}${req.route?.path ?? ''} failed: ${err?.message}`);
      res.status(500).json({ error: 'Internal error' });
    });
  };
}

export interface MfaRouterDeps {
  db: any;
  mfa: MfaService;
  sessions: UserSessionService;
  /** Wrong codes in a live session, per user (`mfa:<userId>`): the sign-in second step's limiter. */
  limiter: LoginRateLimiter;
  /** The password limiter, for the password turning a factor off needs. */
  accountLimiter: LoginRateLimiter;
}

/**
 * Only a person in their own browser session manages their second factor: never an API key, an
 * agent or a token minted from something else, which would let a key holder take it off.
 */
function browserUser(p: Principal, res: Response): boolean {
  if (p.actor.type === 'user' && p.via === 'cookie' && p.sessionId) return true;
  res
    .status(403)
    .json({ error: 'Only a person signed in in the browser manages two-step sign-in' });
  return false;
}

/**
 * The caller's own second factor (ADR-0052), mounted at `/xenon/api/v1/auth` behind the guard and
 * CSRF: `GET /mfa`, `POST /mfa/enroll`, `/mfa/confirm`, `/mfa/recovery-codes` and `/mfa/disable`.
 */
export function makeMfaRouter({
  db,
  mfa,
  sessions,
  limiter,
  accountLimiter,
}: MfaRouterDeps): Router {
  const router = Router();

  /** Checks a code under the per-user limiter; answers 429 or 403 itself and returns false. */
  const checkSecond = async (
    req: Request,
    res: Response,
    userId: string,
    input: { code?: unknown; recoveryCode?: unknown },
  ): Promise<boolean> => {
    const ip = clientIp(req);
    const key = `mfa:${userId}`;
    const gate = limiter.begin(key, ip);
    if (!gate.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
      res.status(429).json({ error: 'Too many attempts; try again later' });
      return false;
    }
    try {
      const used = await mfa.verify(userId, {
        ...(typeof input.code === 'string' ? { code: input.code } : {}),
        ...(typeof input.recoveryCode === 'string' ? { recoveryCode: input.recoveryCode } : {}),
      });
      if (!used) {
        limiter.recordFailure(key, ip);
        // Not 401: the dashboard treats any 401 as "signed out".
        res.status(403).json({ error: 'Invalid code' });
        return false;
      }
      limiter.recordSuccess(key, ip);
      return true;
    } finally {
      limiter.end(gate.ticket);
    }
  };

  router.get(
    '/mfa',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.actor.type !== 'user') {
        res.status(403).json({ error: 'Only a user has two-step sign-in' });
        return;
      }
      const s = await mfa.status(p.actor.id);
      res.json({
        enabled: s.enabled,
        enabledAt: s.enabledAt ? s.enabledAt.toISOString() : null,
        recoveryCodesLeft: s.recoveryCodesLeft,
        // Only whether this organisation requires it: the others are not the caller's to list here.
        required: s.requiredBy.includes(p.orgId),
        requiredElsewhere: s.requiredBy.some((id) => id !== p.orgId),
        available: mfa.available,
      });
    }),
  );

  router.post(
    '/mfa/enroll',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (!browserUser(p, res)) return;
      const user = await db.user.findUnique({ where: { id: p.actor.id } });
      if (!user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const offer = await mfa.beginEnrollment(user.id, user.email);
      res.setHeader('Cache-Control', 'no-store');
      res.json(offer);
    }),
  );

  router.post(
    '/mfa/confirm',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (!browserUser(p, res)) return;
      const { code } = req.body ?? {};
      if (typeof code !== 'string' || !code) {
        res.status(400).json({ error: 'code is required' });
        return;
      }
      const ip = clientIp(req);
      const key = `mfa:${p.actor.id}`;
      const gate = limiter.begin(key, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many attempts; try again later' });
        return;
      }
      let codes: string[] | null;
      try {
        codes = await mfa.confirmEnrollment(p.actor.id, code.replace(/\s/g, ''));
        if (!codes) {
          limiter.recordFailure(key, ip);
          res.status(403).json({ error: 'Invalid code' });
          return;
        }
        limiter.recordSuccess(key, ip);
      } finally {
        limiter.end(gate.ticket);
      }
      // This sign-in just proved the factor.
      await sessions.markMfaVerified(p.sessionId!);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ enabled: true, recoveryCodes: codes });
    }),
  );

  router.post(
    '/mfa/recovery-codes',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (!browserUser(p, res)) return;
      const { code } = req.body ?? {};
      if (typeof code !== 'string' || !code) {
        res.status(400).json({ error: 'code is required' });
        return;
      }
      if (!(await checkSecond(req, res, p.actor.id, { code }))) return;
      const codes = await mfa.regenerateRecoveryCodes(p.actor.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ recoveryCodes: codes });
    }),
  );

  /** `{password, code}` or `{password, recoveryCode}`: both factors, since this removes one. */
  router.post(
    '/mfa/disable',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (!browserUser(p, res)) return;
      const { password, code, recoveryCode } = req.body ?? {};
      if (
        typeof password !== 'string' ||
        !password ||
        (typeof code !== 'string' && typeof recoveryCode !== 'string')
      ) {
        res.status(400).json({ error: 'password and code (or recoveryCode) are required' });
        return;
      }
      const user = await db.user.findUnique({ where: { id: p.actor.id } });
      if (!user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const ip = clientIp(req);
      const gate = accountLimiter.begin(user.email, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many attempts; try again later' });
        return;
      }
      try {
        if (!user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
          accountLimiter.recordFailure(user.email, ip);
          res.status(403).json({ error: 'Current password is incorrect' });
          return;
        }
      } finally {
        accountLimiter.end(gate.ticket);
      }
      if (!(await checkSecond(req, res, user.id, { code, recoveryCode }))) return;
      await mfa.disable(user.id);
      res.status(204).end();
    }),
  );
  return router;
}

/** `GET|PUT /xenon/api/v1/security/settings` (`security:manage`), ADR-0052. */
export function makeSecuritySettingsRouter(settings: SecuritySettingsService): Router {
  const router = Router();
  const manage = requirePermission('security:manage');
  router.get(
    '/settings',
    manage,
    wrap(async (req, res) => {
      res.json(await settings.get(req.principal!.orgId));
    }),
  );
  router.put(
    '/settings',
    manage,
    wrap(async (req, res) => {
      const { mfaRequired } = req.body ?? {};
      if (mfaRequired === undefined) {
        res.json(await settings.get(req.principal!.orgId));
        return;
      }
      res.json(await settings.setMfaRequired(req.principal!, mfaRequired));
    }),
  );
  return router;
}
