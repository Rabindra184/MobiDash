import { Router, type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  DEFAULT_TOKEN_TTL_MS,
  MAX_TOKEN_TTL_MS,
  type EnrollmentTokenRecord,
  type NodeEnrollmentService,
} from '../node-gateway/NodeEnrollment';

const log = createLogger('NodeEnrollmentTokenRouter');

function view(r: EnrollmentTokenRecord) {
  return {
    id: r.id,
    name: r.name,
    state: r.state,
    createdBy: r.createdBy,
    expiresAt: r.expiresAt.toISOString(),
    usedAt: r.usedAt ? r.usedAt.toISOString() : null,
    usedByNodeId: r.usedByNodeId,
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  };
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => {
      log.error(`${req.method} ${req.originalUrl.split('?')[0]} failed: ${err?.message ?? err}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      else next(err);
    });

/**
 * Single-use Node enrollment tokens of the caller's organisation (ADR-0016). Mounted at
 * /xenon/api/v1/node-enrollment-tokens; every route needs `nodes:enroll` (organisation admins).
 * A Node that enrolls with one joins the organisation that issued it.
 */
export function makeNodeEnrollmentTokenRouter(tokens: NodeEnrollmentService): Router {
  const router = Router();
  const canEnroll = requirePermission('nodes:enroll');

  router.get(
    '/',
    canEnroll,
    wrap(async (req, res) => {
      res.json({ tokens: (await tokens.list(req.principal!.orgId)).map(view) });
    }),
  );

  router.post(
    '/',
    canEnroll,
    wrap(async (req, res) => {
      const p = req.principal!;
      const { name, expiresInMinutes } = req.body ?? {};
      if (name !== undefined && (typeof name !== 'string' || name.length > 200)) {
        res.status(400).json({ error: 'name must be a string of at most 200 characters' });
        return;
      }
      let ttlMs = DEFAULT_TOKEN_TTL_MS;
      if (expiresInMinutes !== undefined) {
        const minutes = Number(expiresInMinutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes * 60_000 > MAX_TOKEN_TTL_MS) {
          res
            .status(400)
            .json({ error: 'expiresInMinutes must be a whole number from 1 to 10080 (7 days)' });
          return;
        }
        ttlMs = minutes * 60_000;
      }
      const created = await tokens.create({
        orgId: p.orgId,
        createdBy: { type: p.actor.type, id: p.actor.id },
        name,
        ttlMs,
      });
      // The only time the token is shown.
      res.status(201).json({ token: created.token, ...view(created.record) });
    }),
  );

  router.delete(
    '/:tokenId',
    canEnroll,
    wrap(async (req, res) => {
      const outcome = await tokens.revoke(req.principal!.orgId, req.params.tokenId);
      if (outcome === 'missing') {
        res.status(404).json({ error: 'Enrollment token not found' });
        return;
      }
      if (outcome === 'spent') {
        res.status(409).json({ error: 'Enrollment token is already used or revoked' });
        return;
      }
      res.status(204).end();
    }),
  );

  return router;
}
