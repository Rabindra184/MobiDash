import { Router } from 'express';
import type { Request, Response } from 'express';
import { createLogger } from '@xenon/core';
import { requirePermission } from '../auth/middleware';
import { SdkLeaseError, type SdkLeaseService } from '../lease/SdkLeaseService';
import { ManualNotAllowedError } from '../session/LeasedSessionService';

const log = createLogger('SdkLeaseRouter');

/** What `/sdk/version` says this Hub offers, in the plugin's words. */
export const SDK_FEATURES = ['leases', 'heartbeat', 'lease-groups', 'lease-queue'];

/**
 * SDK leases (docs/adr/0030), mounted at `/xenon/api/v1/sdk` and, for the plugin's clients, at
 * `/xenon/api/sdk`. The routes, bodies and error codes are the plugin's:
 *
 *   GET    /version                    { pluginVersion, supports }
 *   GET    /leases                     the organisation's live leases (no tokens)
 *   POST   /leases                     { filters | members, durationMs?, heartbeatSeconds?,
 *                                        waitMs?, reason?, buildId? }: 201 granted, 202 waiting
 *   GET    /leases/:id?waitMs=         200 granted, 202 waiting; counts as a heartbeat
 *   POST   /leases/:id/heartbeat
 *   POST   /leases/:id/extend          { durationMs }
 *   DELETE /leases/:id                 204
 *
 * Everything but the list needs `reservations:own`, and `/leases/:id` the lease's token in
 * `x-xenon-lease-token`. A lease is its organisation's: another one's is a wrong token (403).
 */
export function makeSdkLeaseRouter(leases: SdkLeaseService, hubVersion: string): Router {
  const router = Router();
  const canLease = requirePermission('reservations:own');

  const token = (req: Request): string | undefined => {
    const raw = req.headers['x-xenon-lease-token'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };

  const fail = (res: Response, err: unknown, what: string) => {
    if (err instanceof SdkLeaseError) {
      return res.status(err.status).json({
        error: err.code,
        ...(err.code === 'bad_request' ? { details: err.message } : { message: err.message }),
        ...err.extra,
      });
    }
    log.error(`${what} failed: ${(err as Error).message}`);
    return res.status(500).json({ error: 'internal', message: 'internal error' });
  };

  router.get('/version', requirePermission('devices:read'), (_req, res) => {
    res.json({ pluginVersion: hubVersion, supports: SDK_FEATURES });
  });

  router.get('/leases', requirePermission('devices:read'), async (req, res) => {
    try {
      res.json({ leases: await leases.list(req.principal!.orgId, req.principal!) });
    } catch (err) {
      fail(res, err, 'list');
    }
  });

  router.post('/leases', canLease, async (req, res) => {
    // An SDK lease can run tests: refused, never silently created as a test lease.
    if (req.body?.manual === true) {
      const err = new ManualNotAllowedError('An SDK lease cannot be a manual session');
      return res.status(400).json({ error: err.code, message: err.message });
    }
    try {
      // Never an agent's lease from here: only /xenon/mcp takes heartbeat-free leases.
      const answer = await leases.create(req.principal!, req.body ?? {});
      res.status(answer.status === 'granted' ? 201 : 202).json(answer.body);
    } catch (err) {
      fail(res, err, 'create');
    }
  });

  router.get('/leases/:id', canLease, async (req, res) => {
    const raw = req.query.waitMs;
    const waitMs =
      raw === undefined ? 0 : typeof raw === 'string' && /^\d{1,6}$/.test(raw) ? Number(raw) : -1;
    // A client that leaves ends the wait.
    const left = new AbortController();
    res.on('close', () => left.abort());
    try {
      const answer = await leases.get(
        req.principal!.orgId,
        req.params.id,
        token(req),
        waitMs,
        left.signal,
      );
      if (left.signal.aborted) return;
      res.status(answer.status === 'granted' ? 200 : 202).json(answer.body);
    } catch (err) {
      if (left.signal.aborted) return;
      fail(res, err, 'get');
    }
  });

  router.post('/leases/:id/heartbeat', canLease, async (req, res) => {
    try {
      res.json(await leases.heartbeat(req.principal!.orgId, req.params.id, token(req)));
    } catch (err) {
      fail(res, err, 'heartbeat');
    }
  });

  router.post('/leases/:id/extend', canLease, async (req, res) => {
    try {
      res.json(
        await leases.extend(req.principal!.orgId, req.params.id, token(req), req.body?.durationMs),
      );
    } catch (err) {
      fail(res, err, 'extend');
    }
  });

  router.delete('/leases/:id', canLease, async (req, res) => {
    try {
      await leases.release(req.principal!.orgId, req.params.id, token(req));
      res.status(204).send();
    } catch (err) {
      fail(res, err, 'release');
    }
  });

  return router;
}
