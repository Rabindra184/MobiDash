import { Router } from 'express';
import type { CookieOptions, NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon/core';
import { SESSION_COOKIE } from '../auth/credentials';
import type { LoginRateLimiter } from '../auth/LoginRateLimiter';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import {
  checkPasswordPolicy,
  hashPassword,
  normalizeEmail,
  verifyPassword,
} from '../auth/passwords';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { randomToken } from '../auth/secrets';
import { UserService } from '../auth/UserService';
import type { UserSessionService } from '../auth/UserSessionService';

const log = createLogger('AuthRouter');

export const LOGIN_FAILED = 'Invalid email or password';

export interface AuthRouterDeps {
  db: any;
  sessions: UserSessionService;
  limiter: LoginRateLimiter;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * `Secure` unless the request reached a localhost Hub over plain HTTP. `X-Forwarded-Proto: https`
 * can only add `Secure`, never remove it, so honouring it here trusts the proxy for nothing.
 */
export function cookieIsSecure(req: Request): boolean {
  const host = first(req.headers.host) ?? '';
  let hostname = '';
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return true;
  }
  const proto = first(req.headers['x-forwarded-proto'])?.split(',')[0].trim().toLowerCase();
  const https = (req.socket as any)?.encrypted === true || proto === 'https';
  return !(LOCAL_HOSTS.has(hostname) && !https);
}

function cookieOptions(req: Request): CookieOptions {
  return { httpOnly: true, sameSite: 'lax', path: '/xenon', secure: cookieIsSecure(req) };
}

/** The address the request came from; the Hub trusts no forwarding header for it. */
function clientIp(req: Request): string {
  return req.socket?.remoteAddress ?? '';
}

function wrap(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err: Error) => {
      // The message only: never the body, which holds passwords.
      log.error(`${req.method} ${req.baseUrl}${req.path} failed: ${err?.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      else next(err);
    });
  };
}

let dummyHash: Promise<string> | null = null;
/** A real scrypt hash of nothing anyone knows, so an unknown email costs as much as a wrong password. */
function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomToken());
  return dummyHash;
}

/** The user's organisations, sorted by name then id; a platform admin without any gets Default. */
async function organizationsOf(
  db: any,
  user: { id: string; platformAdmin: boolean },
): Promise<{ id: string; name: string; role: string }[]> {
  const memberships = await db.membership.findMany({
    where: { userId: user.id },
    include: { organization: true },
  });
  const orgs = memberships
    .map((m: any) => ({ id: m.organizationId, name: m.organization.name, role: m.role }))
    .sort((a: any, b: any) =>
      a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1,
    );
  if (orgs.length === 0 && user.platformAdmin) {
    const org = await db.organization.findUnique({ where: { id: DEFAULT_ORG_ID } });
    if (org) orgs.push({ id: org.id, name: org.name, role: 'org_admin' });
  }
  return orgs;
}

/**
 * `POST /login`. The only route under /xenon/api reachable without a principal; mount it before
 * the authentication guard. Unknown email, wrong password, disabled user and user without a
 * password all answer the same 401 after the same scrypt work.
 */
export function makeLoginRouter({ db, sessions, limiter }: AuthRouterDeps): Router {
  const router = Router();
  const users = new UserService(db);

  router.post(
    '/login',
    wrap(async (req, res) => {
      const { email, password } = req.body ?? {};
      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        res.status(400).json({ error: 'email and password are required' });
        return;
      }
      const ip = clientIp(req);
      const gate = limiter.begin(email, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many sign-in attempts; try again later' });
        return;
      }

      let user: any;
      try {
        user = await users.findByEmail(normalizeEmail(email));
        const hash: string = user?.passwordHash ?? (await dummyPasswordHash());
        const matches = await verifyPassword(password, hash);
        if (!user || !user.passwordHash || user.status !== 'active' || !matches) {
          limiter.recordFailure(email, ip);
          res.status(401).json({ error: LOGIN_FAILED });
          return;
        }
        limiter.recordSuccess(email, ip);
      } finally {
        limiter.end(email, ip);
      }

      const organizations = await organizationsOf(db, user);
      if (organizations.length === 0) {
        // The password was right, so saying why is no leak.
        res.status(403).json({ error: 'Your account does not belong to any organisation' });
        return;
      }
      const session = await sessions.create(user.id, organizations[0].id, {
        userAgent: first(req.headers['user-agent']),
        ip,
      });
      await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      res.cookie(SESSION_COOKIE, session.token, {
        ...cookieOptions(req),
        expires: session.expiresAt,
      });
      res.json({
        user: { id: user.id, email: user.email, name: user.name },
        organizations,
        csrfToken: session.csrfToken,
      });
    }),
  );
  return router;
}

/**
 * `POST /logout` and `POST /password`. Mount behind `requireAuth` and `csrfGuard`, so a cookie
 * caller must send `X-Xenon-CSRF`.
 */
export function makeAuthRouter({ db, sessions, limiter }: AuthRouterDeps): Router {
  const router = Router();
  // Revocation is done here, keeping the caller's own session; no onRevoke hook.
  const users = new UserService(db);

  router.post(
    '/logout',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.via === 'cookie' && p.sessionId) await sessions.revoke(p.sessionId);
      res.clearCookie(SESSION_COOKIE, cookieOptions(req));
      res.status(204).end();
    }),
  );

  router.post(
    '/password',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.actor.type !== 'user') {
        res.status(403).json({ error: 'Only a user can change their password' });
        return;
      }
      const { current, next } = req.body ?? {};
      if (typeof current !== 'string' || typeof next !== 'string') {
        res.status(400).json({ error: 'current and next are required' });
        return;
      }
      const user = await db.user.findUnique({ where: { id: p.actor.id } });
      if (!user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const ip = clientIp(req);
      const gate = limiter.begin(user.email, ip);
      if (!gate.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
        res.status(429).json({ error: 'Too many attempts; try again later' });
        return;
      }
      try {
        // Not 401: the dashboard treats any 401 as "signed out".
        if (!user.passwordHash || !(await verifyPassword(current, user.passwordHash))) {
          limiter.recordFailure(user.email, ip);
          res.status(403).json({ error: 'Current password is incorrect' });
          return;
        }
      } finally {
        limiter.end(user.email, ip);
      }
      const problem = checkPasswordPolicy(next);
      if (problem) {
        res.status(400).json({ error: problem });
        return;
      }
      await users.setPassword(user.id, next);
      await sessions.revokeAllForUser(user.id, p.via === 'cookie' ? p.sessionId : undefined);
      res.status(204).end();
    }),
  );
  return router;
}
