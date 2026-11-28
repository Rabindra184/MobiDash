import { Router }          from 'express';
import type { NodeRegistry } from '../node-registry/NodeRegistry';

export function makeDeviceRouter(nodeRegistry: NodeRegistry): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const nodes   = nodeRegistry.getAll();
    const devices = nodes.flatMap((n) =>
      n.devices.map((d) => ({ ...d, nodeId: n.nodeId, nodeHost: n.host }))
    );
    res.json(devices);
  });

  return router;
}
