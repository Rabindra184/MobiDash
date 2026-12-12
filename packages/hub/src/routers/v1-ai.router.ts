import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { AiSettingsError, type AiSettingsService } from '../ai/AiSettingsService';

const log = createLogger('AiRouter');

/**
 * The organisation's AI provider (docs/adr/0043), mounted at `/xenon/api/v1/ai`. All need
 * `ai:manage` (org admins): the settings name where lab data is sent.
 *
 *   GET    /settings        provider, model, address, whether a key is stored (never the key),
 *                           what is in effect, and the providers Xenon knows
 *   PUT    /settings        change any of them; `apiKey` sets a key, `clearApiKey` removes it; audited
 *   DELETE /settings        forget the organisation's own settings (the Hub's environment applies)
 *   POST   /settings/test   ask the provider a trivial question with what the page shows
 */
export function makeAiRouter(ai: AiSettingsService): Router {
  const router = Router();
  const manage = requirePermission('ai:manage');

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof AiSettingsError) {
      return res.status(err.status).json({
        error: err.code,
        message: err.message,
        ...(err.field ? { field: err.field } : {}),
      });
    }
    log.error(`${what} failed: ${(err as Error).message}`);
    return res.status(500).json({ error: 'internal', message: 'internal error' });
  };

  router.get('/settings', manage, async (req, res) => {
    try {
      res.json(await ai.view(req.principal!.orgId));
    } catch (err) {
      fail(res, err, 'read AI settings');
    }
  });

  router.put('/settings', manage, async (req, res) => {
    try {
      res.json(await ai.update(req.principal!, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      fail(res, err, 'save AI settings');
    }
  });

  router.delete('/settings', manage, async (req, res) => {
    try {
      res.json(await ai.reset(req.principal!));
    } catch (err) {
      fail(res, err, 'reset AI settings');
    }
  });

  router.post('/settings/test', manage, async (req, res) => {
    try {
      res.json(await ai.test(req.principal!, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      fail(res, err, 'test AI settings');
    }
  });

  return router;
}
