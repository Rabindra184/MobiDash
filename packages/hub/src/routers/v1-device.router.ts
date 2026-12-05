import { Router } from 'express';
import type { Principal } from '../auth/principal';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { parseCapabilities } from '../device/capabilities';
import { requirePermission } from '../auth/middleware';
import { DeviceHistoryService, HISTORY_LIMIT_MAX } from '../device/deviceHistory';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import type { StreamRelay } from '../stream/StreamRelay';
import type { DeviceSetService } from '../device/DeviceSetService';
import { audited, NO_AUDIT, type AuditSink } from '../audit/AuditService';
import { devicesWithDuplicateIdentity } from '../device/identity';
import { deviceHealthWarnings } from '../node-gateway/health';
import { nextBookings } from '../booking/BookingService';
import {
  DeviceNotFoundError,
  DeviceStateConflictError,
  type DeviceAdminService,
} from '../device/DeviceAdminService';

/** A booking starting within this long is shown on its device ("Booked 14:00"). */
const NEXT_BOOKING_WITHIN_MS = 24 * 60 * 60 * 1000;

/** Limits on people's metadata (docs/adr/0020). */
const METADATA_MAX_KEYS = 32;
const METADATA_MAX_KEY = 64;
const METADATA_MAX_VALUE = 256;

/** A JSON object of short strings, or a message saying what is wrong with it. */
function parseMetadata(value: unknown): Record<string, string> | string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'metadata must be an object of strings';
  }
  const entries = Object.entries(value);
  if (entries.length > METADATA_MAX_KEYS)
    return `metadata may have at most ${METADATA_MAX_KEYS} keys`;
  for (const [k, v] of entries) {
    if (k === '' || k.length > METADATA_MAX_KEY) {
      return `metadata keys must be 1 to ${METADATA_MAX_KEY} characters`;
    }
    if (typeof v !== 'string' || v.length > METADATA_MAX_VALUE) {
      return `metadata values must be strings of at most ${METADATA_MAX_VALUE} characters`;
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * Devices known to the v1 path, from the database, in the caller's organisation only.
 * Mounted at /xenon/api/v1/devices.
 * The live screen is a WebSocket on the same prefix (see StreamRelay).
 * `GET /:id/history` is the device's state history (DEV-010), by the `id` this list returns
 * (a udid is unique only per host).
 * `PUT /:id/metadata` replaces people's metadata on the device (`devices:maintain`, ADR-0020).
 * `POST /:id/block|unblock|quarantine|unquarantine` and `GET|PUT /:id/tags` are the operator
 * actions, by `id` (`devices:maintain`; reading tags `devices:read`). 409 while the device is
 * leased or reserved.
 */
export function makeV1DeviceRouter(
  db: any,
  gateway: Pick<NodeGateway, 'isConnected'>,
  relay?: Pick<StreamRelay, 'openStreams'>,
  options: {
    sets?: Pick<DeviceSetService, 'membershipOf'>;
    audit?: AuditSink;
    /** Team pools (ADR-0038): devices hidden from the caller are left out, or 404. */
    visibility?: TeamVisibility;
    /** Maintenance and quarantine (`POST /:id/block|unblock|quarantine|unquarantine`). */
    admin?: Pick<
      DeviceAdminService,
      'enterMaintenance' | 'exitMaintenance' | 'quarantine' | 'unquarantine'
    >;
  } = {},
): Router {
  const router = Router();
  const audit = options.audit ?? NO_AUDIT;
  const hiddenDevice = async (p: Principal, id: string): Promise<boolean> => {
    if (!options.visibility) return false;
    const device = await db.device.findFirst({
      where: { id, organizationId: p.orgId },
      select: { udid: true },
    });
    return !!device && (await options.visibility.deviceHidden(p, device.udid));
  };

  router.get('/', requirePermission('devices:read'), async (req, res) => {
    try {
      const organizationId = req.principal!.orgId;
      const hidden = (await options.visibility?.hiddenUdids(req.principal!)) ?? new Set<string>();
      const devices = await db.device.findMany({
        where: {
          nodeId: { not: null },
          organizationId,
          ...(hidden.size > 0 && { udid: { notIn: [...hidden] } }),
        },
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
      // An SDK lease's reservation is owned by the lease (ADR-0030): its holder is who took it.
      const sdkLeaseIds = leases
        .filter((l: any) => l.kind === 'RESERVATION' && l.ownerType === 'sdk_lease')
        .map((l: any) => l.ownerId);
      const sdkLeases = sdkLeaseIds.length
        ? await db.sdkLease.findMany({
            where: { id: { in: sdkLeaseIds }, organizationId },
            select: { id: true, createdById: true },
          })
        : [];
      const sdkHolder = new Map<string, string>(
        sdkLeases.map((l: any) => [l.id, l.createdById] as [string, string]),
      );
      const sdkLeaseOf = new Map<string, string>();
      for (const l of leases) {
        if (l.kind === 'OWNERSHIP' && l.ownerType === 'session')
          sessionOf.set(l.deviceId, l.ownerId);
        if (l.kind === 'RESERVATION' && l.ownerType === 'sdk_lease') {
          sdkLeaseOf.set(l.deviceId, l.ownerId);
          reservationOf.set(l.deviceId, {
            by: sdkHolder.get(l.ownerId) ?? l.ownerId,
            until: l.expiresAt,
          });
        } else if (l.kind === 'RESERVATION') {
          reservationOf.set(l.deviceId, { by: l.ownerId, until: l.expiresAt });
        }
      }
      // By device id: the same udid may be another organisation's device on another host.
      const streaming = new Map((relay?.openStreams() ?? []).map((s) => [s.deviceId, s.viewers]));
      const duplicates = await devicesWithDuplicateIdentity(db, organizationId);
      // Only for the devices listed above, so a hidden device's booking is never named.
      const booked = await nextBookings(
        db,
        organizationId,
        devices.map((d: any) => d.id),
        NEXT_BOOKING_WITHIN_MS,
      );
      const sets =
        (await options.sets?.membershipOf(organizationId, [
          ...new Set<string>(devices.map((d: any) => d.udid)),
        ])) ?? new Map();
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
          // The Node's code for why it cannot use the device; the stored one is stale otherwise.
          notReadyReason: d.connectionState === 'NOT_READY' ? (d.notReadyReason ?? null) : null,
          // Another row of the same udid has a claim on the phone: not granted (XEN-104).
          identityConflict: duplicates.has(d.id),
          connectionChangedAt: d.connectionChangedAt?.toISOString() ?? null,
          nodeId: d.nodeId,
          nodeName: nodeNames.get(d.nodeId) ?? null,
          nodeOnline: gateway.isConnected(d.nodeId),
          viewers: streaming.get(d.id) ?? 0,
          model: d.model ?? null,
          manufacturer: d.manufacturer ?? null,
          // real, emulator or simulator, as the Node reported it (docs/adr/0039).
          deviceType: d.deviceType ?? 'real',
          tags: parseTags(d.tags),
          metadata: d.metadata ?? {},
          pool: sets.get(d.udid)?.pool ?? null,
          groups: sets.get(d.udid)?.groups ?? [],
          // What the device's Node will attempt on it (ADR-0019); null from an older Node.
          capabilities: parseCapabilities(d.reportedCapabilities),
          // The Node's newest health sample (docs/adr/0023); null until one arrives.
          health: d.health ?? null,
          healthReportedAt: d.healthReportedAt?.toISOString() ?? null,
          healthWarnings: deviceHealthWarnings(d.health),
          batteryLevel: d.health?.battery?.level_percent ?? d.batteryLevel ?? null,
          thermalStatus: d.health?.thermal ?? d.thermalStatus ?? null,
          sessionId: sessionOf.get(d.id) ?? null,
          reservedBy: reservationOf.get(d.id)?.by ?? null,
          reservedUntil: reservationOf.get(d.id)?.until.toISOString() ?? null,
          // The SDK lease holding the device, when one does (ADR-0030); its token is never shown.
          sdkLeaseId: sdkLeaseOf.get(d.id) ?? null,
          // The first booking starting within 24 hours (XEN-132); null when none does.
          nextBooking: booked.get(d.id) ?? null,
        })),
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/:id/metadata', requirePermission('devices:maintain'), async (req, res) => {
    const metadata = parseMetadata(req.body?.metadata);
    if (typeof metadata === 'string') {
      res.status(400).json({ error: 'invalid_request', message: metadata });
      return;
    }
    try {
      const orgId = req.principal!.orgId;
      // Another organisation's device is as unknown as a made-up id.
      const device = await db.device.findFirst({
        where: { id: req.params.id, organizationId: orgId },
        select: { id: true, udid: true },
      });
      if (!device) {
        res.status(404).json({ error: 'Device not found' });
        return;
      }
      await audited(
        audit,
        {
          orgId,
          action: 'device.metadata_update',
          target: { type: 'device', id: device.id },
          detail: { udid: device.udid, keys: Object.keys(metadata).length },
        },
        () =>
          db.device.updateMany({
            where: { id: device.id, organizationId: orgId },
            data: { metadata },
          }),
      );
      res.json({ id: device.id, metadata });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Operator maintenance by Device.id (a udid is unique only per host). Another organisation's
  // device, or one a team pool hides from the caller, is 404.
  const canMaintain = requirePermission('devices:maintain');
  const visibleDevice = async (p: Principal, id: string) => {
    const device = await db.device.findFirst({
      where: { id, organizationId: p.orgId },
      select: { id: true, udid: true, tags: true },
    });
    if (!device || (await options.visibility?.deviceHidden(p, device.udid))) return null;
    return device as { id: string; udid: string; tags: string | null };
  };
  const maintenance = (
    action: 'enterMaintenance' | 'exitMaintenance' | 'quarantine' | 'unquarantine',
    path: string,
    needsReason = false,
  ) =>
    router.post(`/:id/${path}`, canMaintain, async (req, res) => {
      const reason = req.body?.reason;
      if (needsReason && (typeof reason !== 'string' || reason.length === 0)) {
        res.status(400).json({ error: 'invalid_request', message: 'reason is required' });
        return;
      }
      // The OpenAPI schema says minLength 1: an empty reason would replace the default note.
      if (reason !== undefined && (typeof reason !== 'string' || reason.length === 0)) {
        res
          .status(400)
          .json({ error: 'invalid_request', message: 'reason must be a non-empty string' });
        return;
      }
      try {
        const admin = options.admin;
        const device = await visibleDevice(req.principal!, req.params.id);
        if (!admin || !device) {
          res.status(404).json({ error: 'Device not found' });
          return;
        }
        const target = { deviceId: device.id, udid: device.udid };
        const orgId = req.principal!.orgId;
        const state =
          action === 'enterMaintenance'
            ? await admin.enterMaintenance(orgId, target, reason)
            : action === 'quarantine'
              ? await admin.quarantine(orgId, target, reason)
              : await admin[action](orgId, target);
        res.json({ id: device.id, udid: device.udid, state });
      } catch (err: any) {
        if (err instanceof DeviceNotFoundError) res.status(404).json({ error: 'Device not found' });
        else if (err instanceof DeviceStateConflictError)
          res.status(409).json({ error: 'conflict', message: err.message });
        else res.status(500).json({ error: err.message });
      }
    });
  maintenance('enterMaintenance', 'block');
  maintenance('exitMaintenance', 'unblock');
  maintenance('quarantine', 'quarantine', true);
  maintenance('unquarantine', 'unquarantine');

  router.get('/:id/tags', requirePermission('devices:read'), async (req, res) => {
    try {
      const device = await visibleDevice(req.principal!, req.params.id);
      if (!device) {
        res.status(404).json({ error: 'Device not found' });
        return;
      }
      res.json({ tags: parseTags(device.tags) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/:id/tags', canMaintain, async (req, res) => {
    const tags = req.body?.tags;
    if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) {
      res
        .status(400)
        .json({ error: 'invalid_request', message: 'tags must be an array of strings' });
      return;
    }
    try {
      const device = await visibleDevice(req.principal!, req.params.id);
      if (!device) {
        res.status(404).json({ error: 'Device not found' });
        return;
      }
      await db.device.updateMany({
        where: { id: device.id, organizationId: req.principal!.orgId },
        data: { tags: JSON.stringify(tags) },
      });
      res.json({ tags });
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
      if (await hiddenDevice(req.principal!, req.params.id)) {
        res.status(404).json({ error: 'Device not found' });
        return;
      }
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
