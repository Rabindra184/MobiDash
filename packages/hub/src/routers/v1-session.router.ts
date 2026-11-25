import { Router } from 'express';
import type { Request, Response } from 'express';
import { requirePermission } from '../auth/middleware';
import { SESSION_OWNED_BY_ANOTHER, mayActOnSession } from '../auth/sessionOwnership';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { PoolAccessError, SelectorError } from '../device/selection';
import type { LeasedSessionService, SessionOutcome } from '../session/LeasedSessionService';
import { ScreenshotError, type ScreenshotService } from '../session/ScreenshotService';
import { DeviceConfigError, type DeviceConfigService } from '../session/DeviceConfigService';
import type { CommandTimeline } from '../automation/CommandTimeline';

const MAX_WAIT_MS = 120_000;

const HTTP_STATUS: Record<SessionOutcome['status'], number> = {
  ALLOCATED: 201,
  QUEUED: 202,
  FAILED: 503,
  TIMED_OUT: 408,
  CANCELLED: 200,
  ENDED: 200,
  EXPIRED: 200,
};

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * Lease-backed sessions on the Node protocol v1 path. Mounted at /xenon/api/v1/sessions.
 *
 *   GET    /                 the organisation's sessions, newest first (?limit=&before=)
 *   POST   /                 { capabilities, ttlMs?, queueTimeoutMs?, priority?, waitMs? }
 *   GET    /:sessionId       poll a queued request, or read an allocated one
 *   POST   /:sessionId/renew { ttlMs? }
 *   POST   /:sessionId/screenshots  capture the session's device; a screenshot artifact
 *   POST   /:sessionId/device-config { locale?, timeZone?, appearance?, fontScale?,
 *                            displayDensity?, time?, location? }: set them on the session's
 *                            device until the lease ends (ADR-0024)
 *   GET    /:sessionId/commands     the timeline of an Appium session (?after=<seq>&limit=)
 *   DELETE /:sessionId       cancel a queued request or end an allocated session
 *                            (?result=failed&reason=... records a failed run)
 *
 * Creating, renewing and ending need `sessions:create`; reading needs only membership of the
 * session's organisation, so a viewer can follow a run. Renewing and ending are bound to the
 * session's creator: someone else's session of the organisation answers 403 unless the caller's
 * role may act on others' sessions (`auth/sessionOwnership.ts`); another organisation's 404.
 */
export function makeV1SessionRouter(
  sessions: LeasedSessionService,
  screenshots?: ScreenshotService,
  deviceConfig?: DeviceConfigService,
  timeline?: CommandTimeline,
): Router {
  const router = Router();
  const canCreate = requirePermission('sessions:create');
  const canControl = requirePermission('devices:control');

  /** Answers 404 or 403 and returns false unless the caller may act on this session. */
  async function mayAct(req: Request, res: Response): Promise<boolean> {
    const p = req.principal!;
    const creator = await sessions.creatorOf(req.params.sessionId, p.orgId);
    if (!creator) {
      res.status(404).json({ error: 'unknown session' });
      return false;
    }
    if (!mayActOnSession(p, creator)) {
      res.status(403).json({ error: SESSION_OWNED_BY_ANOTHER });
      return false;
    }
    return true;
  }

  // Any member may list: the listing shows what `GET /:sessionId` already shows them.
  router.get('/', async (req, res) => {
    try {
      const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return res.status(400).json({ error: 'limit must be a positive whole number' });
      }
      let before: Date | undefined;
      if (typeof req.query.before === 'string') {
        before = new Date(req.query.before);
        if (Number.isNaN(before.getTime())) {
          return res.status(400).json({ error: 'before must be a timestamp' });
        }
      }
      res.json(await sessions.list(req.principal!.orgId, { limit, before }));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/', canCreate, async (req, res) => {
    try {
      const body = req.body ?? {};
      const waitMs = optionalNumber(body.waitMs);
      const outcome = await sessions.create(req.principal!, body.capabilities ?? {}, {
        ttlMs: optionalNumber(body.ttlMs),
        queueTimeoutMs: optionalNumber(body.queueTimeoutMs),
        priority: optionalNumber(body.priority),
        waitMs: waitMs === undefined ? undefined : Math.min(waitMs, MAX_WAIT_MS),
      });
      res.status(HTTP_STATUS[outcome.status]).json(outcome);
    } catch (err: any) {
      if (err instanceof ReservationOwnerError || err instanceof PoolAccessError) {
        return res.status(403).json({ error: err.message });
      }
      if (err instanceof SelectorError) {
        return res.status(400).json({ error: 'invalid_selector', message: err.message });
      }
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:sessionId', async (req, res) => {
    try {
      // Another organisation's session answers 404, like an unknown one.
      const outcome = await sessions.get(req.params.sessionId, req.principal!.orgId);
      if (!outcome) return res.status(404).json({ error: 'unknown session' });
      res.json(outcome);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Readable like the session itself: a viewer can follow a run (docs/adr/0026).
  router.get('/:sessionId/commands', async (req, res) => {
    if (!timeline) {
      return res.status(503).json({ error: 'timeline_unavailable', message: 'not configured' });
    }
    const after = req.query.after === undefined ? undefined : Number(req.query.after);
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    if (after !== undefined && (!Number.isInteger(after) || after < -1)) {
      return res.status(400).json({ error: 'after must be a whole number' });
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return res.status(400).json({ error: 'limit must be a positive whole number' });
    }
    try {
      const page = await timeline.list(req.principal!.orgId, req.params.sessionId, {
        after,
        limit,
      });
      if (!page) return res.status(404).json({ error: 'unknown session' });
      res.json(page);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/:sessionId/renew', canCreate, async (req, res) => {
    try {
      const orgId = req.principal!.orgId;
      if (!(await mayAct(req, res))) return;
      const expiresAt = await sessions.renew(
        req.params.sessionId,
        orgId,
        optionalNumber(req.body?.ttlMs),
      );
      if (!expiresAt) return res.status(409).json({ error: 'lease is no longer held' });
      res.json({ sessionId: req.params.sessionId, expiresAt });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Bound to the session's creator like every other session action (auth/sessionOwnership.ts).
  router.post('/:sessionId/screenshots', canControl, async (req, res) => {
    if (!screenshots) {
      return res.status(503).json({ error: 'screenshots_unavailable', message: 'not configured' });
    }
    try {
      const shot = await screenshots.take(req.principal!, req.params.sessionId);
      res.status(201).json(shot);
    } catch (err: any) {
      if (err instanceof ScreenshotError) {
        return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Bound to the session's creator, like screenshots; cleanup puts every setting back.
  router.post('/:sessionId/device-config', canControl, async (req, res) => {
    if (!deviceConfig) {
      return res
        .status(503)
        .json({ error: 'device_config_unavailable', message: 'not configured' });
    }
    try {
      const applied = await deviceConfig.configure(req.principal!, req.params.sessionId, req.body);
      res.json(applied);
    } catch (err: any) {
      if (err instanceof DeviceConfigError) {
        return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      }
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.delete('/:sessionId', canCreate, async (req, res) => {
    try {
      if (!(await mayAct(req, res))) return;
      // ?result=failed&reason=... lets a test runner record its outcome in session history.
      const result = req.query.result === 'failed' ? 'failed' : 'success';
      const reason = typeof req.query.reason === 'string' ? req.query.reason : 'ended_by_client';
      const ended = await sessions.end(req.params.sessionId, req.principal!.orgId, reason, result);
      res.status(ended ? 204 : 404).end();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
