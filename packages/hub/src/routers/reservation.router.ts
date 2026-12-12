// packages/hub/src/routers/reservation.router.ts
import { Router, Request, Response } from 'express';
import {
  ReservationBookedError,
  ReservationManager,
  ReservationOwnerError,
} from '../reservation/ReservationManager';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { can } from '../auth/principal';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { TeamQuotaError } from '../lease/LeaseService';
import { PoolAccessError, SelectorError, TeamRequiredError } from '../device/selection';
const log = createLogger('ReservationRouter');

export function createReservationRouter(
  manager: ReservationManager,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  const canReserve = requirePermission('reservations:own');

  // Everything here is within the caller's organisation; another one's device is "not found".
  // Listing needs `devices:read`; reserving and releasing need `reservations:own`.

  // GET /xenon/api/reservation — list the organisation's active reservations
  router.get('/', requirePermission('devices:read'), async (req: Request, res: Response) => {
    try {
      const p = req.principal!;
      // Someone else's reservation of a device hidden from the caller is left out (ADR-0038).
      const hidden = (await visibility?.hiddenUdids(p)) ?? new Set<string>();
      const reservations = (await manager.listReservations(p.orgId)).filter(
        (d: any) => !hidden.has(d.udid) || d.reservedBy === p.actor.id,
      );
      res.json({
        success: true,
        reservations: reservations.map((d: any) => ({
          udid: d.udid,
          host: d.host,
          name: d.name,
          platform: d.platform,
          reservedBy: d.reservedBy,
          version: d.version,
          reservedByName: d.reservedByName,
          reservedAt: d.reservedAt,
          reservedUntil: d.reservedUntil,
          reservationReason: d.reservationReason,
          remainingMs: d.reservedUntil ? d.reservedUntil - Date.now() : 0,
        })),
      });
    } catch (err: any) {
      log.error(`Failed to list reservations: ${err.message}`);
      res.status(500).json({ success: false, error: 'Failed to list reservations' });
    }
  });

  // POST /xenon/api/reservation/:udid/reserve
  router.post('/:udid/reserve', canReserve, async (req: Request, res: Response) => {
    const { udid } = req.params;
    // The owner is the caller. A `reservedBy` in the body is accepted for older clients and ignored.
    const { duration, reason, team } = req.body ?? {};
    const owner = req.principal!.actor.id;

    // The team to charge, by id or name (ADR-0046): needed when several of the caller's teams
    // could be charged for the device and one has a device limit.
    if (team !== undefined && (typeof team !== 'string' || team === '' || team.length > 256)) {
      return res.status(400).json({
        success: false,
        error: 'team must be a team id or name',
      });
    }

    if (!duration) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: duration',
      });
    }

    try {
      const device = await manager.reserve(
        req.principal!.orgId,
        udid,
        owner,
        duration,
        reason,
        req.principal!.actor.type,
        req.principal!.teamId ?? null,
        team,
      );
      res.json({
        success: true,
        message: `Device ${udid} reserved for ${owner}`,
        reservation: {
          udid: device.udid,
          reservedBy: device.reservedBy,
          reservedAt: device.reservedAt,
          reservedUntil: device.reservedUntil,
          reservationReason: device.reservationReason,
          expiresAt: new Date(device.reservedUntil).toISOString(),
        },
      });
    } catch (err: any) {
      if (err instanceof PoolAccessError) {
        return res.status(403).json({ success: false, error: err.message });
      }
      if (err instanceof SelectorError && !(err instanceof TeamRequiredError)) {
        return res.status(400).json({ success: false, error: err.message });
      }
      if (err instanceof TeamQuotaError || err instanceof TeamRequiredError) {
        // A team device limit (ADR-0046): the caller's to act on, not a server failure.
        return res
          .status(err instanceof TeamQuotaError ? 409 : 400)
          .json({ success: false, error: err.code, message: err.message });
      }
      // A booked slot reaches into the reservation (XEN-132): the caller's to act on.
      if (err instanceof ReservationBookedError) {
        return res.status(409).json({ success: false, error: 'booked', message: err.message });
      }
      log.error(`Failed to reserve device ${udid}: ${err.message}`);
      if (err instanceof ReservationOwnerError) {
        return res.status(403).json({ success: false, error: err.message });
      }
      const status = err.message.includes('not found')
        ? 404
        : err.message.includes('already reserved') || err.message.includes('Cannot reserve')
          ? 409
          : err.message.includes('Invalid duration')
            ? 400
            : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/reservation/:udid/release
  router.post('/:udid/release', canReserve, async (req: Request, res: Response) => {
    const { udid } = req.params;
    try {
      // Releasing your own needs `reservations:own`; someone else's also needs `devices:maintain`.
      await manager.release(
        req.principal!.orgId,
        udid,
        req.principal!.actor.id,
        can(req.principal!, 'devices:maintain'),
      );
      res.json({ success: true, message: `Reservation released for device ${udid}` });
    } catch (err: any) {
      log.error(`Failed to release reservation for ${udid}: ${err.message}`);
      if (err instanceof ReservationOwnerError) {
        return res.status(403).json({ success: false, error: err.message });
      }
      const status = err.message.includes('not found')
        ? 404
        : err.message.includes('not reserved')
          ? 400
          : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  return router;
}
