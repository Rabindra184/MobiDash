import { Router } from 'express';
import { requirePermission } from '../auth/middleware';
import type { NodeGateway } from '../node-gateway/NodeGateway';

/** Lifecycle states in which a device is in use by a session. */
const BUSY_STATES = ['LEASED', 'EXECUTING', 'CLEANUP'];

/**
 * Nodes enrolled on the v1 path, from the database, in the caller's organisation only.
 * Mounted at /xenon/api/v1/nodes. Reading Nodes needs the same permission as reading devices.
 */
export function makeV1NodeRouter(db: any, gateway: Pick<NodeGateway, 'isConnected'>): Router {
  const router = Router();

  router.get('/', requirePermission('devices:read'), async (req, res) => {
    try {
      const organizationId = req.principal!.orgId;
      const nodes = await db.node.findMany({
        where: { organizationId },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          host: true,
          hostPlatform: true,
          agentVersion: true,
          protocolVersion: true,
          lastHeartbeatAt: true,
          createdAt: true,
        },
      });
      const ids = nodes.map((n: any) => n.id);
      // Device counts per Node, limited to this organisation's devices.
      const [total, busy] = await Promise.all([
        db.device.groupBy({
          by: ['nodeId'],
          where: { organizationId, nodeId: { in: ids } },
          _count: { _all: true },
        }),
        db.device.groupBy({
          by: ['nodeId'],
          where: { organizationId, nodeId: { in: ids }, lifecycleState: { in: BUSY_STATES } },
          _count: { _all: true },
        }),
      ]);
      const countOf = (rows: any[]) =>
        new Map<string, number>(rows.map((r) => [r.nodeId, r._count._all]));
      const totals = countOf(total);
      const busies = countOf(busy);
      res.json(
        nodes.map((n: any) => ({
          id: n.id,
          name: n.name,
          host: n.host ?? null,
          hostPlatform: n.hostPlatform ?? null,
          agentVersion: n.agentVersion ?? null,
          protocolVersion: n.protocolVersion ?? null,
          // Live connection on this Hub, not the stored status column, which lags a crash.
          online: gateway.isConnected(n.id),
          lastHeartbeatAt: n.lastHeartbeatAt ? n.lastHeartbeatAt.toISOString() : null,
          enrolledAt: n.createdAt.toISOString(),
          deviceCount: totals.get(n.id) ?? 0,
          devicesBusy: busies.get(n.id) ?? 0,
        })),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
