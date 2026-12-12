import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  DeviceSetError,
  type DeviceSetKind,
  type DeviceSetService,
} from '../device/DeviceSetService';

const log = createLogger('DeviceSetRouter');

function answerError(res: Response, err: unknown, what: string): void {
  if (err instanceof DeviceSetError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    return;
  }
  log.error(`${what} failed: ${(err as Error)?.message ?? err}`);
  res.status(500).json({ error: 'internal error' });
}

/**
 * Device pools (`/xenon/api/v1/pools`) or groups (`/xenon/api/v1/groups`) of the caller's
 * organisation (docs/adr/0020).
 *
 *   GET    /       list                                                devices:read
 *   POST   /       { name, description?, devices?, members? (pools) }  devices:maintain
 *   GET    /:id    one                                                 devices:read
 *   PATCH  /:id    replaces each field given                           devices:maintain
 *   DELETE /:id    its devices become unrestricted                     devices:maintain
 *
 * `devices` are udids; `members` are `{ type: user | service_account | bootstrap, id }`. Another
 * organisation's pool or group is 404, like an unknown id.
 */
export function makeV1DeviceSetRouter(sets: DeviceSetService, kind: DeviceSetKind): Router {
  const router = Router();
  const canRead = requirePermission('devices:read');
  const canMaintain = requirePermission('devices:maintain');
  const plural = kind === 'pool' ? 'pools' : 'groups';
  const notFound = (res: Response) => res.status(404).json({ error: `unknown ${kind}` });

  router.get('/', canRead, async (req, res) => {
    try {
      res.json({ [plural]: await sets.list(req.principal!.orgId, kind) });
    } catch (err) {
      answerError(res, err, `listing ${plural}`);
    }
  });

  router.post('/', canMaintain, async (req, res) => {
    try {
      res.status(201).json(await sets.create(req.principal!.orgId, kind, req.body ?? {}));
    } catch (err) {
      answerError(res, err, `creating a ${kind}`);
    }
  });

  router.get('/:id', canRead, async (req, res) => {
    try {
      const view = await sets.get(req.principal!.orgId, kind, req.params.id);
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, `reading a ${kind}`);
    }
  });

  router.patch('/:id', canMaintain, async (req, res) => {
    try {
      const view = await sets.update(req.principal!.orgId, kind, req.params.id, req.body ?? {});
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, `changing a ${kind}`);
    }
  });

  router.delete('/:id', canMaintain, async (req, res) => {
    try {
      if (!(await sets.delete(req.principal!.orgId, kind, req.params.id))) return notFound(res);
      res.status(204).end();
    } catch (err) {
      answerError(res, err, `deleting a ${kind}`);
    }
  });

  return router;
}
