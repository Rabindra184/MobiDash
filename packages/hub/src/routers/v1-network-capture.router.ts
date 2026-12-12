import { Router } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';

const log = createLogger('NetworkCaptureRouter');

/**
 * `GET /xenon/api/v1/network-capture/ca` (docs/adr/0034): the PEM certificates of the
 * organisation's Nodes' capture CAs, one after another, for a team to trust in its debug build's
 * `network_security_config`. Only certificates: a CA's key never leaves its Node. A lab with one
 * Node can install the file on a phone as it is (Android 10 measured, 2026-11-27).
 */
export function makeNetworkCaptureRouter(db: any): Router {
  const router = Router();
  router.get('/ca', requirePermission('devices:read'), async (req, res) => {
    try {
      const nodes = await db.node.findMany({
        where: { organizationId: req.principal!.orgId, captureCaPem: { not: null } },
        orderBy: { name: 'asc' },
        select: { name: true, captureCaPem: true },
      });
      // Certificates only, no comment lines: Android's installer refuses a file with them.
      const bundle = nodes.map((n: any) => `${n.captureCaPem.trim()}\n`).join('');
      res
        .type('application/x-pem-file')
        .set('Content-Disposition', 'attachment; filename="xenon-capture-ca.pem"')
        .send(bundle);
    } catch (err) {
      log.error(`capture CA bundle failed: ${(err as Error).message}`);
      res.status(500).json({ error: 'internal', message: 'internal error' });
    }
  });
  return router;
}
