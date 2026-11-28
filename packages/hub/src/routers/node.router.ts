import { Router }          from 'express';
import type { NodeRegistry } from '../node-registry/NodeRegistry';

export function makeNodeRouter(nodeRegistry: NodeRegistry): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const nodes = nodeRegistry.getAll().map((n) => ({
      nodeId:        n.nodeId,
      host:          n.host,
      port:          n.port,
      isDead:        n.isDead,
      lastHeartbeat: new Date(n.lastHeartbeat).toISOString(),
      deviceCount:   n.devices.length,
    }));
    res.json(nodes);
  });

  return router;
}
