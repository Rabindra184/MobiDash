import type { TeamVisibility } from '../teams/TeamVisibility';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import { can } from '../auth/principal';
import type { LabService } from '../lab/LabService';
import { AlertSettingsError, type AlertService } from '../lab/AlertService';

const log = createLogger('LabRouter');

/**
 * Lab operations (docs/adr/0033), mounted at `/xenon/api/v1/lab`:
 *
 *   GET /health                    nodes, devices, what needs attention, queue, last 24 h, alerts
 *   GET /utilisation?days&by       each device's (or Node's) time split into shares, with sessions
 *   GET /alerts?state=open|all     the organisation's alerts
 *   GET /alert-settings            thresholds in minutes, 0 is off
 *   PUT /alert-settings            needs `devices:maintain`; audited
 *
 * and `makeMetricsRouter` at `/xenon/api/v1/metrics`: Prometheus text for the caller's
 * organisation. Everything else needs `devices:read`.
 */
export function makeLabRouter(
  lab: LabService,
  alerts: AlertService,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  const read = requirePermission('devices:read');
  // What names a device hidden from the caller (team pools, ADR-0038) is left out; counts stay.
  const hiddenIds = async (req: Request) =>
    new Set((await visibility?.hiddenDeviceIds(req.principal!)) ?? []);
  const shownAlerts = async <T extends { subjectType: string; subjectId: string }>(
    req: Request,
    list: T[],
  ) => {
    const hidden = await hiddenIds(req);
    return hidden.size
      ? list.filter((a) => a.subjectType !== 'device' || !hidden.has(a.subjectId))
      : list;
  };

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof AlertSettingsError) {
      return res.status(400).json({ error: 'bad_request', message: err.message });
    }
    log.error(`${what} failed: ${(err as Error).message}`);
    return res.status(500).json({ error: 'internal', message: 'internal error' });
  };

  router.get('/health', read, async (req, res) => {
    try {
      const orgId = req.principal!.orgId;
      const health = await lab.health(orgId, await shownAlerts(req, await alerts.list(orgId)));
      const hidden = await hiddenIds(req);
      res.json(
        hidden.size
          ? {
              ...health,
              attention: health.attention.filter(
                (a) => a.subjectType !== 'device' || !hidden.has(a.id),
              ),
              // A hidden device's stream is not named either; the hour's totals stay.
              streams: {
                ...health.streams,
                open: health.streams.open.filter((o) => !hidden.has(o.deviceId)),
                lastHour: health.streams.lastHour && {
                  ...health.streams.lastHour,
                  failingDevices: health.streams.lastHour.failingDevices.filter(
                    (f) => !hidden.has(f.deviceId),
                  ),
                },
              },
            }
          : health,
      );
    } catch (err) {
      fail(res, err, 'lab health');
    }
  });

  router.get('/utilisation', read, async (req, res) => {
    try {
      const report = await lab.utilisation(req.principal!.orgId, req.query);
      const hidden = await hiddenIds(req);
      res.json(
        hidden.size && report.by === 'device'
          ? {
              ...report,
              items: (report.items as { id: string | null }[]).filter(
                (i) => !i.id || !hidden.has(i.id),
              ),
            }
          : report,
      );
    } catch (err) {
      fail(res, err, 'utilisation');
    }
  });

  router.get('/alerts', read, async (req, res) => {
    try {
      res.json({
        alerts: await shownAlerts(req, await alerts.list(req.principal!.orgId, req.query)),
      });
    } catch (err) {
      fail(res, err, 'alerts');
    }
  });

  router.get('/alert-settings', read, async (req, res) => {
    try {
      res.json({
        ...(await alerts.settings(req.principal!.orgId)),
        canChange: can(req.principal!, 'devices:maintain'),
      });
    } catch (err) {
      fail(res, err, 'alert settings');
    }
  });

  router.put('/alert-settings', requirePermission('devices:maintain'), async (req, res) => {
    try {
      res.json(
        await alerts.updateSettings(req.principal!, (req.body ?? {}) as Record<string, unknown>),
      );
    } catch (err) {
      fail(res, err, 'alert settings');
    }
  });

  return router;
}

export function makeMetricsRouter(lab: LabService, alerts: AlertService): Router {
  const router = Router();
  router.get('/', requirePermission('devices:read'), async (req, res) => {
    try {
      const orgId = req.principal!.orgId;
      const text = await lab.metrics(orgId, await alerts.list(orgId, { limit: 200 }));
      res.type('text/plain; version=0.0.4; charset=utf-8').send(text);
    } catch (err) {
      log.error(`metrics failed: ${(err as Error).message}`);
      res.status(500).type('text/plain').send('# metrics unavailable\n');
    }
  });
  return router;
}
