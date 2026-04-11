// packages/hub/src/routers/device-mgmt.router.ts
import { Router, Request, Response } from 'express';
import { DeviceBlockManager } from '../reservation/DeviceBlockManager';
import { createLogger } from '@xenon/core';
const log = createLogger('DeviceMgmtRouter');

export function createDeviceMgmtRouter(blockManager: DeviceBlockManager): Router {
  const router = Router();

  // POST /xenon/api/devices/:udid/block
  router.post('/:udid/block', async (req: Request, res: Response) => {
    try {
      await blockManager.blockDevice(req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} blocked` });
    } catch (err: any) {
      log.error(`Failed to block device ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/unblock
  router.post('/:udid/unblock', async (req: Request, res: Response) => {
    try {
      await blockManager.unblockDevice(req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} unblocked` });
    } catch (err: any) {
      log.error(`Failed to unblock device ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/tags — update tags
  router.post('/:udid/tags', async (req: Request, res: Response) => {
    const { tags } = req.body;
    if (!Array.isArray(tags)) {
      return res.status(400).json({ success: false, error: 'tags must be an array of strings' });
    }
    try {
      await blockManager.updateTags(req.params.udid, tags);
      res.json({ success: true, message: `Tags updated for device ${req.params.udid}` });
    } catch (err: any) {
      log.error(`Failed to update tags for ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // GET /xenon/api/devices/:udid/tags — get tags
  router.get('/:udid/tags', async (req: Request, res: Response) => {
    try {
      const tags = await blockManager.getTags(req.params.udid);
      res.json({ success: true, tags });
    } catch (err: any) {
      log.error(`Failed to get tags for ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  return router;
}
