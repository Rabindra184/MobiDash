import { Router } from 'express';
import type { LeasedSessionService } from '../session/LeasedSessionService';

/**
 * Lease-backed sessions on the Node protocol v1 path. Mounted at /xenon/api/v1/sessions.
 */
export function makeV1SessionRouter(sessions: LeasedSessionService): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    try {
      const capabilities = req.body?.capabilities ?? {};
      const ttlMs = typeof req.body?.ttlMs === 'number' ? req.body.ttlMs : undefined;
      const outcome = await sessions.create(capabilities, { ttlMs });
      const status = { ALLOCATED: 201, QUEUED: 202, FAILED: 503 }[outcome.status];
      res.status(status).json(outcome);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/:sessionId/renew', async (req, res) => {
    try {
      const ttlMs = typeof req.body?.ttlMs === 'number' ? req.body.ttlMs : undefined;
      const expiresAt = await sessions.renew(req.params.sessionId, ttlMs);
      if (!expiresAt) return res.status(409).json({ error: 'lease is no longer held' });
      res.json({ sessionId: req.params.sessionId, expiresAt });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/:sessionId', async (req, res) => {
    try {
      const ended = await sessions.end(req.params.sessionId, 'ended_by_client');
      res.status(ended ? 204 : 404).end();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
