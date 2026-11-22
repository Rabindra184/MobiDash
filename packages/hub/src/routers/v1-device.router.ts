import { Router } from 'express';
import { parseCapabilities } from '../device/capabilities';
import { requirePermission } from '../auth/middleware';
import { DeviceHistoryService, HISTORY_LIMIT_MAX } from '../device/deviceHistory';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { StreamRelay } from '../stream/StreamRelay';

/**
 * Devices known to the v1 path, from the database, in the caller's organisation only.
 * Mounted at /xenon/api/v1/devices.
 * The live screen is a WebSocket on the same prefix (see StreamRelay).
 * `GET /:id/history` is the device's state history (DEV-010), by the `id` this list returns
 * (a udid is unique only per host).
 */
export function makeV1DeviceRouter(
  db: any,
  gateway: Pick<NodeGateway, 'isConnected'>,
  relay?: Pick<StreamRelay, 'openStreams'>,
): Router {
  const router = Router();

  router.get('/', requirePermission('devices:read'), async (req, res) => {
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
      // Who holds each device: read from its active leases (only LeaseService changes them).
      const leases = await db.deviceLease.findMany({
        where: {
          organizationId,
          state: 'ACTIVE',
          expiresAt: { gt: new Date() },
          kind: { in: ['OWNERSHIP', 'RESERVATION'] },
          deviceId: { in: devices.map((d: any) => d.id) },
        },
        select: { deviceId: true, kind: true, ownerType: true, ownerId: true, expiresAt: true },
      });
      const sessionOf = new Map<string, string>();
      const reservationOf = new Map<string, { by: string; until: Date }>();
      for (const l of leases) {
        if (l.kind === 'OWNERSHIP' && l.ownerType === 'session')
          sessionOf.set(l.deviceId, l.ownerId);
        if (l.kind === 'RESERVATION')
          reservationOf.set(l.deviceId, { by: l.ownerId, until: l.expiresAt });
      }
      // By device id: the same udid may be another organisation's device on another host.
      const streaming = new Map((relay?.openStreams() ?? []).map((s) => [s.deviceId, s.viewers]));
      res.json(
        devices.map((d: any) => ({
          id: d.id,
          udid: d.udid,
          name: d.name,
          platform: d.platform,
          osVersion: d.sdk,
          // Operational state; whether the device is reachable is connectionState (XEN-101).
          state: d.lifecycleState,
          stateReason: d.stateReason,
          connectionState: d.connectionState,
          connectionChangedAt: d.connectionChangedAt?.toISOString() ?? null,
          nodeId: d.nodeId,
          nodeName: nodeNames.get(d.nodeId) ?? null,
          nodeOnline: gateway.isConnected(d.nodeId),
          viewers: streaming.get(d.id) ?? 0,
          tags: parseTags(d.tags),
          // What the device's Node will attempt on it (ADR-0019); null from an older Node.
          capabilities: parseCapabilities(d.reportedCapabilities),
          batteryLevel: d.batteryLevel ?? null,
          thermalStatus: d.thermalStatus ?? null,
          sessionId: sessionOf.get(d.id) ?? null,
          reservedBy: reservationOf.get(d.id)?.by ?? null,
          reservedUntil: reservationOf.get(d.id)?.until.toISOString() ?? null,
        })),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /xenon/api/v1/devices/:id/history?kind=lifecycle|connection&limit=&cursor=
  const history = new DeviceHistoryService(db);
  router.get('/:id/history', requirePermission('devices:read'), async (req, res) => {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
    const limit = typeof req.query.limit === 'string' ? req.query.limit : undefined;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    if (kind !== undefined && kind !== 'lifecycle' && kind !== 'connection') {
      res.status(400).json({ error: 'kind must be lifecycle or connection' });
      return;
    }
    const n = limit === undefined ? undefined : Number(limit);
    if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > HISTORY_LIMIT_MAX)) {
      res.status(400).json({ error: `limit must be an integer from 1 to ${HISTORY_LIMIT_MAX}` });
      return;
    }
    if (cursor !== undefined && !/^\d{1,19}$/.test(cursor)) {
      res.status(400).json({ error: 'cursor must be an event id' });
      return;
    }
    try {
      const page = await history.list(req.principal!.orgId, req.params.id, {
        kind,
        limit: n,
        before: cursor,
      });
      // Another organisation's device is as unknown as a made-up id.
      if (!page) res.status(404).json({ error: 'Device not found' });
      else res.json(page);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

/** Tags are stored as a JSON array (the tags route) or, from older writers, comma-separated. */
function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((t): t is string => typeof t === 'string');
  } catch {
    // not JSON: fall through to the comma-separated form
  }
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}
