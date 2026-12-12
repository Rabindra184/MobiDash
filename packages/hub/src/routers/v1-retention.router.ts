import { Router } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  RetentionSettingsError,
  type RetentionSettingsService,
} from '../retention/RetentionSettings';

const log = createLogger('v1-retention');

/**
 * The organisation's retention (docs/adr/0051), at `/xenon/api/v1/retention`:
 *
 *   GET /   { artifacts: { <kind>: { days, hubDefault, effective } }, audit, legalHold, ... }
 *           artifacts:read
 *   PUT /   { artifacts?: { <kind>: days | null }, auditDays?, legalHold?, legalHoldReason? }
 *           retention:manage (org admins)
 */
export function makeV1RetentionRouter(settings: RetentionSettingsService): Router {
  const router = Router();
  router.get('/', requirePermission('artifacts:read'), async (req, res) => {
    try {
      res.json(await settings.view(req.principal!.orgId));
    } catch (err) {
      log.error(`retention settings failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });
  router.put('/', requirePermission('retention:manage'), async (req, res) => {
    try {
      res.json(await settings.update(req.principal!, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      if (err instanceof RetentionSettingsError) {
        return res.status(err.status).json({ error: 'bad_request', message: err.message });
      }
      log.error(`retention settings update failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });
  return router;
}
