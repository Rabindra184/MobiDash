import { Router }        from 'express';
import type { BuildService } from '../build/BuildService';

export function makeBuildRouter(buildService: BuildService): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    try {
      const builds = await buildService.listAll();
      res.json(builds);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/', async (req, res) => {
    try {
      const name  = req.body?.name ?? 'Default Build';
      const build = await buildService.getOrCreateBuild(name);
      res.status(200).json(build);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/:id/end', async (req, res) => {
    try {
      await buildService.endBuild(req.params.id);
      res.json({ status: 'ok' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
