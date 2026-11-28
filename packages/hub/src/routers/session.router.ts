import { Router }          from 'express';
import type { SessionRouter } from '../session/SessionRouter';

export function makeSessionRouter(sessionRouter: SessionRouter): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    try {
      const capabilities = req.body?.capabilities ?? req.body ?? {};
      const traceId      = (req.headers['x-trace-id'] as string) ?? '';
      const result       = await sessionRouter.create(capabilities, traceId);
      const status       = result.status === 'QUEUED' ? 202 : 200;
      res.status(status).json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
