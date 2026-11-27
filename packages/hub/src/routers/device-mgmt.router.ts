// packages/hub/src/routers/device-mgmt.router.ts
import { Router, Request, Response } from 'express';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { DeviceBlockManager } from '../reservation/DeviceBlockManager';
import { createLogger } from '@xenon/core';
import { requirePermission } from '../auth/middleware';
const log = createLogger('DeviceMgmtRouter');

/**
 * 404 for an unknown device (another organisation's included), 409 when its current state
 * forbids the change.
 */
function statusFor(err: any): number {
  if (err?.message?.includes('not found')) return 404;
  if (err?.name === 'DeviceStateConflictError') return 409;
  return 500;
}

export function createDeviceMgmtRouter(
  blockManager: DeviceBlockManager,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  // Changes need `devices:maintain`; reading tags needs `devices:read`. Guarded per route, not
  // with router.use: other routers share the /xenon/api/devices prefix.
  const canMaintain = requirePermission('devices:maintain');

  // POST /xenon/api/devices/:udid/block
  router.post('/:udid/block', canMaintain, async (req: Request, res: Response) => {
    try {
      await blockManager.blockDevice(req.principal!.orgId, req.params.udid, req.body?.reason);
      res.json({ success: true, message: `Device ${req.params.udid} blocked` });
    } catch (err: any) {
      log.error(`Failed to block device ${req.params.udid}: ${err.message}`);
      const status = statusFor(err);
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/unblock
  router.post('/:udid/unblock', canMaintain, async (req: Request, res: Response) => {
    try {
      await blockManager.unblockDevice(req.principal!.orgId, req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} unblocked` });
    } catch (err: any) {
      log.error(`Failed to unblock device ${req.params.udid}: ${err.message}`);
      const status = statusFor(err);
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/quarantine  { reason }
  router.post('/:udid/quarantine', canMaintain, async (req: Request, res: Response) => {
    const reason = req.body?.reason;
    if (typeof reason !== 'string' || reason.length === 0) {
      return res.status(400).json({ success: false, error: 'reason is required' });
    }
    try {
      await blockManager.quarantineDevice(req.principal!.orgId, req.params.udid, reason);
      res.json({ success: true, message: `Device ${req.params.udid} quarantined` });
    } catch (err: any) {
      log.error(`Failed to quarantine device ${req.params.udid}: ${err.message}`);
      res.status(statusFor(err)).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/unquarantine
  router.post('/:udid/unquarantine', canMaintain, async (req: Request, res: Response) => {
    try {
      await blockManager.unquarantineDevice(req.principal!.orgId, req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} released from quarantine` });
    } catch (err: any) {
      log.error(`Failed to unquarantine device ${req.params.udid}: ${err.message}`);
      res.status(statusFor(err)).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/tags — update tags
  router.post('/:udid/tags', canMaintain, async (req: Request, res: Response) => {
    const { tags } = req.body;
    if (!Array.isArray(tags)) {
      return res.status(400).json({ success: false, error: 'tags must be an array of strings' });
    }
    try {
      await blockManager.updateTags(req.principal!.orgId, req.params.udid, tags);
      res.json({ success: true, message: `Tags updated for device ${req.params.udid}` });
    } catch (err: any) {
      log.error(`Failed to update tags for ${req.params.udid}: ${err.message}`);
      const status = statusFor(err);
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // GET /xenon/api/devices/:udid/tags — get tags
  router.get(
    '/:udid/tags',
    requirePermission('devices:read'),
    async (req: Request, res: Response) => {
      try {
        // A device hidden from the caller (team pools, ADR-0038) is not found.
        if (await visibility?.deviceHidden(req.principal!, req.params.udid)) {
          throw new Error(`Device not found: ${req.params.udid}`);
        }
        const tags = await blockManager.getTags(req.principal!.orgId, req.params.udid);
        res.json({ success: true, tags });
      } catch (err: any) {
        log.error(`Failed to get tags for ${req.params.udid}: ${err.message}`);
        const status = statusFor(err);
        res.status(status).json({ success: false, error: err.message });
      }
    },
  );

  return router;
}
