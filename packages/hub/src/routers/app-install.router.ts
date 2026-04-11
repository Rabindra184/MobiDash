import { Router, Request, Response } from 'express';
import { createLogger } from '@xenon/core';
import type { AppInstaller } from '../apps/AppInstaller';

const log = createLogger('AppInstallRouter');

export function createAppInstallRouter(installer: AppInstaller, hubBaseUrl: string): Router {
  const router = Router();

  router.post('/:udid/install-repository-app', async (req: Request, res: Response) => {
    const { udid } = req.params;
    const { appId } = req.body;

    if (!appId) {
      return res.status(400).json({ error: 'appId is required in request body' });
    }

    try {
      const downloadUrl = `${hubBaseUrl}/xenon/api/apps/${appId}/download`;
      const result = await installer.installOnDevice(appId, udid, { downloadUrl });
      res.json({ success: true, message: result.message ?? `Installed app ${appId} on ${udid}` });
    } catch (err: any) {
      log.error(`Install from repository failed for ${udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ error: err.message });
    }
  });

  return router;
}
