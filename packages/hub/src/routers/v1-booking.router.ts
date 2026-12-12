import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { BookingError, type BookingService } from '../booking/BookingService';

const log = createLogger('BookingRouter');

/**
 * Bookings of a device for a future slot (XEN-132), mounted at `/xenon/api/v1/bookings`:
 *
 *   GET    /?from&to&deviceId&mine   { bookings }  (`devices:read`; epoch milliseconds, 31 days)
 *   POST   /                         201 { booking, warnings }  (`reservations:own`)
 *   GET    /:id                      { booking }  (`devices:read`)
 *   DELETE /:id                      { booking }  (`reservations:own`; others' also `devices:maintain`)
 *
 * Errors are `{ error: code, message }`: 400 bad_request, 403 not_allowed, 404 not_found, 409
 * overlaps_booking | busy | booked | too_many_bookings | bad_state.
 */
export function makeV1BookingRouter(bookings: BookingService): Router {
  const router = Router();

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof BookingError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    }
    log.error(`${what} failed: ${(err as Error).message}`);
    return res.status(500).json({ error: 'internal', message: 'internal error' });
  };

  const timeOf = (raw: unknown): number =>
    typeof raw === 'string' && /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;

  router.get('/', requirePermission('devices:read'), async (req, res) => {
    try {
      const { deviceId, mine } = req.query;
      if (deviceId !== undefined && (typeof deviceId !== 'string' || deviceId.length > 200)) {
        throw new BookingError(400, 'bad_request', 'deviceId must be a device id');
      }
      const list = await bookings.list(req.principal!, {
        from: timeOf(req.query.from),
        to: timeOf(req.query.to),
        deviceId: deviceId as string | undefined,
        mine: mine === 'true' || mine === '1',
      });
      res.json({ bookings: list });
    } catch (err) {
      fail(res, err, 'list');
    }
  });

  router.post('/', requirePermission('reservations:own'), async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const answer = await bookings.create(req.principal!, body);
      res.status(201).json(answer);
    } catch (err) {
      fail(res, err, 'create');
    }
  });

  router.get('/:id', requirePermission('devices:read'), async (req, res) => {
    try {
      res.json({ booking: await bookings.get(req.principal!, req.params.id) });
    } catch (err) {
      fail(res, err, 'get');
    }
  });

  router.delete('/:id', requirePermission('reservations:own'), async (req, res) => {
    try {
      res.json({ booking: await bookings.cancel(req.principal!, req.params.id) });
    } catch (err) {
      fail(res, err, 'cancel');
    }
  });

  return router;
}
