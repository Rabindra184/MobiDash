import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { WebhookError, type WebhookEndpointService } from '../webhooks/v1/WebhookEndpointService';

const log = createLogger('WebhookRouter');

function answerError(res: Response, err: unknown, what: string): void {
  if (err instanceof WebhookError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  // Never the error's message: a database or network error can quote a webhook URL.
  log.error(`${what} failed (${(err as Error)?.name ?? 'error'})`);
  res.status(500).json({ error: 'internal error' });
}

/**
 * The organisation's v1 webhooks (`/xenon/api/v1/webhooks`, docs/adr/0028). Every route needs
 * `webhooks:manage` (org admins): a webhook's URL is a credential of the service it posts to.
 *
 *   GET    /events                                 what can be subscribed to
 *   GET    /                                       list (URLs redacted)
 *   POST   /    { url, events, name?, format?, template?, active? }   → { webhook, secret }
 *   GET    /:id                                    one
 *   PATCH  /:id                                    replaces each field given
 *   DELETE /:id                                    with its deliveries
 *   POST   /:id/rotate-secret                      → { secret }
 *   POST   /:id/test    { event? }                 sends a sample now: status and time only
 *   GET    /:id/deliveries?status=&limit=&before=  newest first
 *   POST   /:id/deliveries/:deliveryId/redeliver   queues a finished delivery again
 *
 * Another organisation's webhook or delivery is 404, like an unknown id.
 */
export function makeV1WebhookRouter(webhooks: WebhookEndpointService): Router {
  const router = Router();
  const canManage = requirePermission('webhooks:manage');
  const notFound = (res: Response) => res.status(404).json({ error: 'unknown webhook' });

  router.get('/events', canManage, (_req, res) => {
    res.json({ events: webhooks.events() });
  });

  router.get('/', canManage, async (req, res) => {
    try {
      res.json({ webhooks: await webhooks.list(req.principal!.orgId) });
    } catch (err) {
      answerError(res, err, 'listing webhooks');
    }
  });

  router.post('/', canManage, async (req, res) => {
    try {
      const p = req.principal!;
      res.status(201).json(await webhooks.create(p.orgId, p.actor, req.body ?? {}));
    } catch (err) {
      answerError(res, err, 'creating a webhook');
    }
  });

  router.get('/:id', canManage, async (req, res) => {
    try {
      const view = await webhooks.get(req.principal!.orgId, req.params.id);
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'reading a webhook');
    }
  });

  router.patch('/:id', canManage, async (req, res) => {
    try {
      const view = await webhooks.update(req.principal!.orgId, req.params.id, req.body ?? {});
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      answerError(res, err, 'changing a webhook');
    }
  });

  router.delete('/:id', canManage, async (req, res) => {
    try {
      if (!(await webhooks.delete(req.principal!.orgId, req.params.id))) return notFound(res);
      res.status(204).end();
    } catch (err) {
      answerError(res, err, 'deleting a webhook');
    }
  });

  router.post('/:id/rotate-secret', canManage, async (req, res) => {
    try {
      const rotated = await webhooks.rotateSecret(req.principal!.orgId, req.params.id);
      if (!rotated) return notFound(res);
      res.json(rotated);
    } catch (err) {
      answerError(res, err, 'rotating a webhook secret');
    }
  });

  router.post('/:id/test', canManage, async (req, res) => {
    try {
      const result = await webhooks.test(req.principal!.orgId, req.params.id, req.body ?? {});
      if (!result) return notFound(res);
      res.json(result);
    } catch (err) {
      answerError(res, err, 'testing a webhook');
    }
  });

  router.get('/:id/deliveries', canManage, async (req, res) => {
    try {
      const page = await webhooks.deliveries(req.principal!.orgId, req.params.id, req.query);
      if (!page) return notFound(res);
      res.json(page);
    } catch (err) {
      answerError(res, err, 'listing webhook deliveries');
    }
  });

  router.post('/:id/deliveries/:deliveryId/redeliver', canManage, async (req, res) => {
    try {
      const view = await webhooks.redeliver(
        req.principal!.orgId,
        req.params.id,
        req.params.deliveryId,
      );
      if (!view) return res.status(404).json({ error: 'unknown delivery' });
      res.json(view);
    } catch (err) {
      answerError(res, err, 'redelivering a webhook event');
    }
  });

  return router;
}
