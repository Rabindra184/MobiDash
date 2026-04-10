import { Router }            from 'express';
import type { BuildService } from '../build/BuildService';

// TODO(P2-Task12): flesh out with POST/GET/DELETE endpoints.
export function makeBuildRouter(buildService: BuildService): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    try {
      const builds = await buildService.list();
      res.json(builds);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
