import { Router } from 'express';
import { requirePermission } from '../auth/middleware';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { NodeAdminService, NodeState } from '../node-gateway/NodeAdminService';
import { nodeStatus } from '../node-gateway/health';

/** Lifecycle states in which a device is in use by a session. */
const BUSY_STATES = ['LEASED', 'EXECUTING', 'CLEANUP'];
/** States in which a draining Node still holds work: reservations too (ADR-0063). */
const HELD_STATES = [...BUSY_STATES, 'RESERVED'];

const iso = (at: Date | null) => (at ? at.toISOString() : null);
const stateView = (s: NodeState) => ({
  id: s.id,
  name: s.name,
  drainedAt: iso(s.drainedAt),
  drainReason: s.drainReason,
  revokedAt: iso(s.revokedAt),
});

/**
 * Nodes enrolled on the v1 path, from the database, in the caller's organisation only.
 * Mounted at /xenon/api/v1/nodes. Reading Nodes needs the same permission as reading devices;
 * draining and revoking need `nodes:enroll`, as adding one does.
 */
export function makeV1NodeRouter(
  db: any,
  gateway: Pick<NodeGateway, 'isConnected'>,
  /** Without it the router only reads. */
  admin?: NodeAdminService,
): Router {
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
          hostHealth: true,
          healthReportedAt: true,
          createdAt: true,
          drainedAt: true,
          drainReason: true,
          revokedAt: true,
        },
      });
      const ids = nodes.map((n: any) => n.id);
      // Device counts per Node, limited to this organisation's devices.
      const [total, busy, held] = await Promise.all([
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
        db.device.groupBy({
          by: ['nodeId'],
          where: { organizationId, nodeId: { in: ids }, lifecycleState: { in: HELD_STATES } },
          _count: { _all: true },
        }),
      ]);
      const countOf = (rows: any[]) =>
        new Map<string, number>(rows.map((r) => [r.nodeId, r._count._all]));
      const totals = countOf(total);
      const busies = countOf(busy);
      const holding = countOf(held);
      res.json(
        nodes.map((n: any) => {
          // Live connection on this Hub, not the stored status column, which lags a crash.
          const online = gateway.isConnected(n.id);
          const { status, reasons } = nodeStatus({
            connected: online,
            hostHealth: n.hostHealth,
            healthReportedAt: n.healthReportedAt,
          });
          return {
            id: n.id,
            name: n.name,
            host: n.host ?? null,
            hostPlatform: n.hostPlatform ?? null,
            agentVersion: n.agentVersion ?? null,
            protocolVersion: n.protocolVersion ?? null,
            online,
            // online, degraded (connected, but its host is short of disk, memory or CPU, or it
            // stopped sampling; docs/adr/0023) or offline. Informational: devices stay leasable.
            status,
            degradedReasons: reasons,
            hostHealth: n.hostHealth ?? null,
            healthReportedAt: n.healthReportedAt ? n.healthReportedAt.toISOString() : null,
            lastHeartbeatAt: n.lastHeartbeatAt ? n.lastHeartbeatAt.toISOString() : null,
            enrolledAt: n.createdAt.toISOString(),
            deviceCount: totals.get(n.id) ?? 0,
            devicesBusy: busies.get(n.id) ?? 0,
            drainedAt: iso(n.drainedAt),
            drainReason: n.drainReason,
            // Draining, with nothing held or being cleaned: safe to take down.
            drained: n.drainedAt !== null && !holding.get(n.id),
            revokedAt: iso(n.revokedAt),
          };
        }),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  if (!admin) return router;
  const change =
    (run: (orgId: string, nodeId: string, req: any) => Promise<NodeState | null>) =>
    async (req: any, res: any) => {
      try {
        const state = await run(req.principal!.orgId, req.params.nodeId, req);
        if (!state) return res.status(404).json({ error: 'Node not found' });
        res.json(stateView(state));
      } catch (err: any) {
        res.status(500).json({ error: err.message });
      }
    };
  const manage = requirePermission('nodes:enroll');

  router.post(
    '/:nodeId/drain',
    manage,
    change(async (orgId, nodeId, req) => {
      const reason = req.body?.reason;
      return admin.drain(orgId, nodeId, typeof reason === 'string' ? reason.trim() : null);
    }),
  );
  router.delete(
    '/:nodeId/drain',
    manage,
    change((orgId, nodeId) => admin.undrain(orgId, nodeId)),
  );
  router.post(
    '/:nodeId/revoke',
    manage,
    change((orgId, nodeId) => admin.revoke(orgId, nodeId)),
  );
  router.post(
    '/:nodeId/restore',
    manage,
    change((orgId, nodeId) => admin.restore(orgId, nodeId)),
  );

  return router;
}
