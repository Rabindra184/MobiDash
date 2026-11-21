import { Router } from 'express';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { StreamRelay } from '../stream/StreamRelay';

/**
 * Devices known to the v1 path, from the database, in the caller's organisation only.
 * Mounted at /xenon/api/v1/devices.
 * The live screen is a WebSocket on the same prefix (see StreamRelay).
 */
export function makeV1DeviceRouter(
  db: any,
  gateway: Pick<NodeGateway, 'isConnected'>,
  relay?: Pick<StreamRelay, 'openStreams'>,
): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const organizationId = req.principal!.orgId;
      const devices = await db.device.findMany({
        where: { nodeId: { not: null }, organizationId },
        orderBy: [{ platform: 'asc' }, { name: 'asc' }],
      });
      const nodes = await db.node.findMany({
        where: { id: { in: devices.map((d: any) => d.nodeId) } },
        select: { id: true, name: true },
      });
      const nodeNames = new Map(nodes.map((n: any) => [n.id, n.name]));
      // By device id: the same udid may be another organisation's device on another host.
      const streaming = new Map((relay?.openStreams() ?? []).map((s) => [s.deviceId, s.viewers]));
      res.json(
        devices.map((d: any) => ({
          id: d.id,
          udid: d.udid,
          name: d.name,
          platform: d.platform,
          osVersion: d.sdk,
          state: d.lifecycleState,
          stateReason: d.stateReason,
          nodeId: d.nodeId,
          nodeName: nodeNames.get(d.nodeId) ?? null,
          nodeOnline: gateway.isConnected(d.nodeId),
          viewers: streaming.get(d.id) ?? 0,
        })),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
