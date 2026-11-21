import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon/core';
import type { PrincipalResolver } from './PrincipalResolver';
import { can, type Permission, type Principal } from './principal';

const log = createLogger('Auth');

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

/**
 * Resolves the caller and sets `req.principal`; answers 401 when there is none, and 503 when a
 * verifier fails (the database is down, say).
 */
export function requireAuth(
  resolver: PrincipalResolver,
  opts: { allowQuery?: boolean } = {},
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    resolver
      .resolveRequest(req, opts)
      .then((principal) => {
        if (!principal) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        req.principal = principal;
        next();
      })
      .catch((err: Error) => {
        // The message only: a verifier error must never echo the credential back into logs.
        log.error(`Authentication unavailable: ${err?.message ?? 'unknown error'}`);
        res.status(503).json({ error: 'Authentication unavailable' });
      });
  };
}

/** Answers 403 unless `req.principal` holds `perm`. Mount after `requireAuth`. */
export function requirePermission(perm: Permission): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.principal) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!can(req.principal, perm)) {
      res.status(403).json({ error: 'Forbidden', permission: perm });
      return;
    }
    next();
  };
}
