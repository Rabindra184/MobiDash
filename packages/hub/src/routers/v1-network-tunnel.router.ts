import { Router, type NextFunction, type Request, type Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  MAX_TUNNEL_TTL_MS,
  TunnelInputError,
  type NetworkTunnelService,
  type TunnelRecord,
} from '../network/NetworkTunnelService';

const log = createLogger('NetworkTunnelRouter');

function view(r: TunnelRecord) {
  return {
    id: r.id,
    name: r.name,
    hosts: r.hosts,
    createdBy: r.createdBy,
    connected: r.connected,
    state: r.closedAt ? 'closed' : r.expiresAt.getTime() <= Date.now() ? 'expired' : 'open',
    expiresAt: r.expiresAt.toISOString(),
    closedAt: r.closedAt ? r.closedAt.toISOString() : null,
    closedReason: r.closedReason,
    createdAt: r.createdAt.toISOString(),
  };
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => {
      log.error(`${req.method} ${req.originalUrl.split('?')[0]} failed: ${err?.message ?? err}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      else next(err);
    });

/**
 * Private-network tunnels of the caller's organisation (ADR-0025), mounted at
 * /xenon/api/v1/network-tunnels. Every route needs `network_tunnels:use`. The tester's client
 * attaches at `/:id/connect` (a WebSocket upgrade, served by NetworkTunnelService, not here).
 */
export function makeV1NetworkTunnelRouter(tunnels: NetworkTunnelService): Router {
  const router = Router();
  const canUse = requirePermission('network_tunnels:use');
  const notFound = (res: Response) => res.status(404).json({ error: 'Network tunnel not found' });

  router.get(
    '/',
    canUse,
    wrap(async (req, res) => {
      res.json({ tunnels: (await tunnels.list(req.principal!.orgId)).map(view) });
    }),
  );

  router.post(
    '/',
    canUse,
    wrap(async (req, res) => {
      const { name, hosts, expiresInMinutes } = req.body ?? {};
      let ttlMs: number | undefined;
      if (expiresInMinutes !== undefined) {
        const minutes = Number(expiresInMinutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes * 60_000 > MAX_TUNNEL_TTL_MS) {
          res
            .status(400)
            .json({ error: 'expiresInMinutes must be a whole number from 1 to 10080 (7 days)' });
          return;
        }
        ttlMs = minutes * 60_000;
      }
      try {
        const created = await tunnels.create(req.principal!, { name, hosts, ttlMs });
        res.status(201).json(view(created));
      } catch (err) {
        if (err instanceof TunnelInputError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  router.get(
    '/:tunnelId',
    canUse,
    wrap(async (req, res) => {
      const found = await tunnels.get(req.principal!.orgId, req.params.tunnelId);
      if (!found) return void notFound(res);
      res.json(view(found));
    }),
  );

  router.delete(
    '/:tunnelId',
    canUse,
    wrap(async (req, res) => {
      const closed = await tunnels.closeTunnel(req.principal!, req.params.tunnelId);
      if (closed === null) return void notFound(res);
      if (closed === 'forbidden') {
        res.status(403).json({ error: 'network tunnel belongs to another user' });
        return;
      }
      res.json(view(closed));
    }),
  );

  return router;
}
