import { Router, Request, Response } from 'express';
import { createLogger } from '@xenon/core';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import type { WebhookRegistry } from '../webhooks/WebhookRegistry';
import type { WebhookDispatcher } from '../webhooks/WebhookDispatcher';

const log = createLogger('WebhookRouter');

export function createWebhookRouter(
  registry: WebhookRegistry,
  dispatcher: WebhookDispatcher,
): Router {
  const router = Router();

  // GET /xenon/api/webhooks — list all webhook configs with parsed events
  router.get('/', async (req: Request, res: Response) => {
    try {
      const configs = await registry.list(req.principal!.orgId);
      const parsed = configs.map((c: any) => ({
        ...c,
        events: (() => {
          try {
            return JSON.parse(c.events);
          } catch {
            return [];
          }
        })(),
      }));
      res.json(parsed);
    } catch (err: any) {
      log.error(`Failed to list webhooks: ${err.message}`);
      res.status(500).json({ error: 'Failed to fetch webhook configurations' });
    }
  });

  // POST /xenon/api/webhooks — register a new webhook
  router.post('/', async (req: Request, res: Response) => {
    const { url, events, type, payloadTemplate } = req.body;

    if (!url || !events || !Array.isArray(events)) {
      return res.status(400).json({ error: 'url and events array are required' });
    }

    try {
      const config = await registry.create(
        url,
        events,
        type,
        payloadTemplate,
        req.principal!.orgId,
      );
      res.status(201).json({
        ...config,
        events: (() => {
          try {
            return JSON.parse((config as any).events);
          } catch {
            return events;
          }
        })(),
      });
    } catch (err: any) {
      log.error(`Failed to create webhook: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /xenon/api/webhooks/:id — delete a webhook config
  router.delete('/:id', async (req: Request, res: Response) => {
    try {
      const deleted = await registry.delete(req.params.id, req.principal!.orgId);
      if (!deleted) return res.status(404).json({ error: 'Not found' });
      res.sendStatus(204);
    } catch (err: any) {
      log.error(`Failed to delete webhook ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /xenon/api/webhooks/test — send a test event to a URL
  router.post('/test', async (req: Request, res: Response) => {
    const { url, type } = req.body;
    if (!url) {
      return res.status(400).json({ error: 'url is required' });
    }
    try {
      await dispatcher.deliverToUrl(url, type ?? 'generic', 'test.ping', {
        message: 'Test webhook from Xenon Orchestrator',
        timestamp: new Date().toISOString(),
      });
      res.json({ success: true });
    } catch (err: any) {
      log.error(`Test webhook failed: ${err.message}`);
      res.status(500).json({ error: `Test failed: ${err.message}` });
    }
  });

  return router;
}
