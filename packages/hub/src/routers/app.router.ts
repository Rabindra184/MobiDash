import { Router, Request, Response } from 'express';
import fs from 'fs';
import { createLogger } from '@xenon/core';
import type { AppRepository } from '../apps/AppRepository';

const log = createLogger('AppRouter');

export function createAppRouter(repo: AppRepository): Router {
  const router = Router();

  router.get('/', async (_req: Request, res: Response) => {
    try {
      const apps = await repo.listApps();
      res.json(apps);
    } catch (err: any) {
      log.error(`Failed to list apps: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:id/download', async (req: Request, res: Response) => {
    try {
      const app = await repo.getAppById(req.params.id);
      if (!app) {
        return res.status(404).json({ error: 'App not found' });
      }
      if (!fs.existsSync(app.filepath)) {
        return res.status(404).json({ error: 'App file not found on disk' });
      }
      res.download(app.filepath, app.filename);
    } catch (err: any) {
      log.error(`Failed to download app ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/', async (req: Request, res: Response) => {
    const files = (req as any).files;
    if (!files || Object.keys(files).length === 0) {
      return res.status(400).json({ error: 'No files were uploaded.' });
    }
    const appFile = files.app;
    if (!appFile) {
      return res.status(400).json({ error: 'Field "app" is required.' });
    }
    try {
      const app = await repo.uploadApp(appFile);
      log.info(`App uploaded: ${app.id} (${app.name})`);
      res.json(app);
    } catch (err: any) {
      log.error(`Failed to upload app: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/:id', async (req: Request, res: Response) => {
    try {
      await repo.deleteApp(req.params.id);
      log.info(`App deleted: ${req.params.id}`);
      res.sendStatus(204);
    } catch (err: any) {
      log.error(`Failed to delete app ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
