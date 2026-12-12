import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { TeamError, type TeamService } from '../teams/TeamService';

const log = createLogger('TeamRouter');

function answerError(res: Response, err: unknown, what: string): void {
  if (err instanceof TeamError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    return;
  }
  log.error(`${what} failed: ${(err as Error)?.message ?? err}`);
  res.status(500).json({ error: 'internal error' });
}

/**
 * Teams of the caller's organisation (`/xenon/api/v1/teams`, docs/adr/0038).
 *
 *   GET    /                            the teams the caller may see      devices:read
 *   GET    /:id                         one                               devices:read
 *   POST   /                            { name, description?, members?,   members:manage
 *                                         maxDevices? }
 *   PATCH  /:id                         { name?, description?,            members:manage
 *                                         maxDevices? }  (null: unlimited)
 *   DELETE /:id                         409 while anything uses it        members:manage
 *   POST   /:id/members                 { type, id }                      members:manage
 *   DELETE /:id/members/:type/:actorId                                    members:manage
 *
 * An org admin sees every team; anyone else sees the teams they are in. Another organisation's
 * team, or one the caller may not see, is 404 like an unknown id. A team says its device limit
 * and how many devices it holds now (`inUse`, ADR-0046), never which.
 */
export function makeV1TeamRouter(teams: TeamService): Router {
  const router = Router();
  const canRead = requirePermission('devices:read');
  const canManage = requirePermission('members:manage');
  const notFound = (res: Response) => res.status(404).json({ error: 'unknown team' });

  router.get('/', canRead, async (req, res) => {
    try {
      res.json({ teams: await teams.list(req.principal!) });
    } catch (err) {
      answerError(res, err, 'listing teams');
    }
  });

  router.post('/', canManage, async (req, res) => {
    try {
      res.status(201).json(await teams.create(req.principal!.orgId, req.body ?? {}));
    } catch (err) {
      answerError(res, err, 'creating a team');
    }
  });

  router.get('/:id', canRead, async (req, res) => {
    try {
      const view = await teams.get(req.principal!, req.params.id);
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'reading a team');
    }
  });

  router.patch('/:id', canManage, async (req, res) => {
    try {
      const view = await teams.update(req.principal!.orgId, req.params.id, req.body ?? {});
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'changing a team');
    }
  });

  router.delete('/:id', canManage, async (req, res) => {
    try {
      if (!(await teams.delete(req.principal!.orgId, req.params.id))) return notFound(res);
      res.status(204).end();
    } catch (err) {
      answerError(res, err, 'deleting a team');
    }
  });

  router.post('/:id/members', canManage, async (req, res) => {
    try {
      const view = await teams.addMember(req.principal!.orgId, req.params.id, req.body ?? {});
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'adding a team member');
    }
  });

  router.delete('/:id/members/:type/:actorId', canManage, async (req, res) => {
    try {
      const view = await teams.removeMember(req.principal!.orgId, req.params.id, {
        type: req.params.type,
        id: req.params.actorId,
      });
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'removing a team member');
    }
  });

  return router;
}
