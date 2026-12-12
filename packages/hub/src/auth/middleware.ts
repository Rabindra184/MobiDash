import { randomBytes } from 'crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import type { PrincipalResolver } from './PrincipalResolver';
import { can, type Permission, type Principal } from './principal';
import { safeEqual } from './secrets';
import { clientAddressOf } from './ipAllowlist';
import type * as http from 'http';
import { currentAuditContext } from '../audit/context';

const log = createLogger('Auth');

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

/** A path segment kept as it is in logs: a word, maybe ending in one digit (`v1`). */
const ROUTE_WORD = /^[a-z][a-z_-]{0,31}\d?$/i;

/**
 * For a log line about a failed request: its method, its path with every id-like segment masked
 * (`/xenon/api/v1/devices/:id/screen`) and a short random request id, which is also sent back in
 * `X-Xenon-Request-Id` so a client's report can be matched with the log. Never the query string
 * (it may carry a stream token) and never a credential.
 */
export function describeFailedRequest(req: Request, res: Response): string {
  const id = randomBytes(4).toString('hex');
  if (!res.headersSent) res.setHeader('X-Xenon-Request-Id', id);
  return `${req.method} ${maskedPath(req)} [${id}]`;
}

/** The request's path with every id-like segment masked; never the query string. */
export function maskedPath(req: Request): string {
  const path = `${req.baseUrl ?? ''}${req.path ?? ''}`
    .split('/')
    .map((seg) => (seg === '' || ROUTE_WORD.test(seg) ? seg : ':id'))
    .join('/')
    .replace(/(.)\/$/, '$1');
  return path || '/';
}

/**
 * Resolves the caller and sets `req.principal`; answers 401 when there is none, and 503 when a
 * verifier fails (the database is down, say). A stream token `?token=` counts only on the media
 * paths of `STREAM_TOKEN_PATHS` (auth/credentials.ts); no API key is ever read from a URL.
 */
export function requireAuth(resolver: PrincipalResolver): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Already resolved by a guard mounted further up (the control proxy names it again): resolving
    // twice would spend a single-use stream token on the first pass.
    if (req.principal) {
      next();
      return;
    }
    resolver
      .resolveRequestOutcome(req)
      .then((outcome) => {
        if (outcome.denied) {
          // Signing out ends only the caller's own session and grants nothing, so a browser on a
          // network its organisation refuses can still clear its cookie (CSRF still applies).
          if (isSignOut(req) && outcome.refused.via === 'cookie') {
            req.principal = outcome.refused;
            next();
            return;
          }
          refuseAddress(req, res, outcome.orgId);
          return;
        }
        const principal = outcome.principal;
        if (!principal) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        req.principal = principal;
        next();
      })
      .catch((err: Error) => {
        // The message only: a verifier error must never echo the credential back into logs.
        const where = describeFailedRequest(req, res);
        log.error(`Authentication unavailable for ${where}: ${err?.message ?? 'unknown error'}`);
        res.status(503).json({ error: 'Authentication unavailable' });
      });
  };
}

/**
 * Records (throttled per organisation and address) that a credential was refused for the address
 * it came from (ADR-0053). The address is the caller's own, so it is no secret to them.
 */
export function recordAddressDenied(req: http.IncomingMessage, orgId: string, where: string): void {
  const address = clientAddressOf(req);
  void currentAuditContext()?.sink?.recordThrottled(`ipdenied|${orgId}|${address}|${where}`, {
    orgId,
    action: 'auth.ip_denied',
    target: { type: 'route', id: where },
    outcome: 'failure',
    reason: 'address not in the IP allowlist',
    ...(address ? { ip: address } : {}),
  });
}

// Express routes `/logout/` to the same handler, so the trailing slash is ignored here too.
const isSignOut = (req: Request) =>
  req.method === 'POST' &&
  `${req.baseUrl ?? ''}${req.path ?? ''}`.replace(/\/+$/, '') === '/xenon/api/v1/auth/logout';

/** 403 `ip_not_allowed`: never 401, which a browser would take for "signed out". */
function refuseAddress(req: Request, res: Response, orgId: string): void {
  recordAddressDenied(req, orgId, maskedPath(req));
  res.status(403).json({
    error: 'ip_not_allowed',
    message: 'This organisation does not allow requests from your network address',
    address: clientAddressOf(req),
  });
}

/** Answers 403 unless `req.principal` holds `perm`. Mount after `requireAuth`. */
export function requirePermission(perm: Permission): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.principal) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!can(req.principal, perm)) {
      const p = req.principal;
      const route = `${req.method} ${maskedPath(req)}`;
      // Repeated by polling clients, so recorded at most once per actor and route a while.
      void currentAuditContext()?.sink?.recordThrottled(
        `denied|${p.orgId}|${p.actor.type}:${p.actor.id}|${p.keyId ?? ''}|${perm}|${route}`,
        {
          orgId: p.orgId,
          action: 'permission.denied',
          target: { type: 'route', id: route },
          outcome: 'failure',
          reason: `needs ${perm}`,
          detail: { permission: perm },
        },
      );
      res.status(403).json({ error: 'Forbidden', permission: perm });
      return;
    }
    next();
  };
}

export const CSRF_HEADER = 'x-xenon-csrf';
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Where `csrfGuard` reads a sign-in session's CSRF token; null once the session has ended. */
export interface CsrfTokenSource {
  csrfTokenFor(sessionId: string): Promise<string | null>;
}

/**
 * Cookie-authenticated POST, PUT, PATCH and DELETE must carry `X-Xenon-CSRF` equal to the
 * session's token (compared in constant time), else 403. Requests authenticated by an API key or
 * the bootstrap principal are exempt: a browser never adds those on its own. Mount after
 * `requireAuth`.
 */
export function csrfGuard(
  tokens: CsrfTokenSource,
  opts: {
    /** Writes a refusal (403, or 503 when the token cannot be read); JSON `{error}` by default. */
    refuse?: (res: Response, status: 403 | 503, message: string) => void;
  } = {},
): RequestHandler {
  const refuse =
    opts.refuse ??
    ((res: Response, status: number, message: string) => {
      res.status(status).json({ error: message });
    });
  return (req: Request, res: Response, next: NextFunction): void => {
    const p = req.principal;
    if (!p || p.via !== 'cookie' || !UNSAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    const sent = req.headers[CSRF_HEADER];
    const header = Array.isArray(sent) ? sent[0] : sent;
    if (!header || !p.sessionId) {
      refuse(res, 403, 'CSRF token missing or invalid');
      return;
    }
    tokens
      .csrfTokenFor(p.sessionId)
      .then((expected) => {
        if (!expected || !safeEqual(header, expected)) {
          refuse(res, 403, 'CSRF token missing or invalid');
          return;
        }
        next();
      })
      .catch((err: Error) => {
        const where = describeFailedRequest(req, res);
        log.error(`CSRF check unavailable for ${where}: ${err?.message ?? 'unknown error'}`);
        refuse(res, 503, 'Authentication unavailable');
      });
  };
}
