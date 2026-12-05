import type { TeamVisibility } from '../teams/TeamVisibility';
import type { ProofBundleService } from '../recordings/ProofBundleService';
import { MarkError } from '../recordings/RecordingMarks';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { requirePermission } from '../auth/middleware';
import { SESSION_OWNED_BY_ANOTHER, mayActOnSession } from '../auth/sessionOwnership';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { PoolAccessError, SelectorError, TeamRequiredError } from '../device/selection';
import { SdkLeaseError } from '../lease/SdkLeaseService';
import {
  GroupRequestError,
  ManualNotAllowedError,
  type LeasedSessionService,
  type SessionGroupOutcome,
} from '../session/LeasedSessionService';

const MAX_WAIT_MS = 120_000;

const HTTP_STATUS: Record<SessionGroupOutcome['status'], number> = {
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
 * Multi-device requests (ADR-0022). Mounted at /xenon/api/v1/session-groups.
 *
 *   POST   /                  { devices: [{ role, capabilities }], ttlMs?, queueTimeoutMs?,
 *                              priority?, waitMs? }: every device or none; a W3C `traceparent`
 *                              header puts each member's spans in the caller's trace (ADR-0040)
 *   GET    /:groupId          poll a queued group, or read an allocated one
 *   POST   /:groupId/renew    { ttlMs? } extends every member's lease at once
 *   DELETE /:groupId          cancel a queued group or end every member's session
 *                             (?result=failed&reason=...)
 *
 * Each member is also an ordinary session at /xenon/api/v1/sessions/:sessionId; renewing or
 * ending one there renews or ends the whole group. Permissions and creator binding are those of
 * the session routes.
 */
export function makeV1SessionGroupRouter(
  sessions: LeasedSessionService,
  proofBundles?: ProofBundleService,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  // A group with a member on a device hidden from the caller is unknown to them (ADR-0038).
  router.param('groupId', async (req, res, next, groupId: string) => {
    try {
      if (visibility && (await visibility.groupHidden(req.principal!, groupId))) {
        res.status(404).json({ error: 'unknown session group' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  });
  const canCreate = requirePermission('sessions:create');

  async function mayAct(req: Request, res: Response): Promise<boolean> {
    const p = req.principal!;
    const creator = await sessions.creatorOfGroup(req.params.groupId, p.orgId);
    if (!creator) {
      res.status(404).json({ error: 'unknown session group' });
      return false;
    }
    if (!mayActOnSession(p, creator)) {
      res.status(403).json({ error: SESSION_OWNED_BY_ANOTHER });
      return false;
    }
    return true;
  }

  router.post('/', canCreate, async (req, res) => {
    try {
      const body = req.body ?? {};
      // A group can run a test: refused, never silently created as a test group.
      if (body.manual === true) {
        const err = new ManualNotAllowedError('A session group cannot be a manual session');
        return res.status(400).json({ error: err.code, message: err.message });
      }
      const waitMs = optionalNumber(body.waitMs);
      const outcome = await sessions.createGroup(req.principal!, body.devices, {
        ttlMs: optionalNumber(body.ttlMs),
        queueTimeoutMs: optionalNumber(body.queueTimeoutMs),
        priority: optionalNumber(body.priority),
        waitMs: waitMs === undefined ? undefined : Math.min(waitMs, MAX_WAIT_MS),
        // Unreadable trace context is no context, never a refusal (ADR-0040).
        trace: { traceparent: req.headers.traceparent, tracestate: req.headers.tracestate },
      });
      res.status(HTTP_STATUS[outcome.status]).json(outcome);
    } catch (err: any) {
      if (err instanceof ReservationOwnerError || err instanceof PoolAccessError) {
        return res.status(403).json({ error: err.message });
      }
      if (err instanceof TeamRequiredError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      if (err instanceof SelectorError) {
        return res.status(400).json({ error: 'invalid_selector', message: err.message });
      }
      if (err instanceof SdkLeaseError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      if (err instanceof GroupRequestError) {
        return res.status(400).json({ error: 'invalid_group', message: err.message });
      }
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:groupId', async (req, res) => {
    try {
      const outcome = await sessions.getGroup(req.params.groupId, req.principal!.orgId);
      if (!outcome) return res.status(404).json({ error: 'unknown session group' });
      res.json(outcome);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // The members' recordings on one clock, for the side-by-side view (docs/adr/0037).
  const canWatch = requirePermission('artifacts:read');
  router.get('/:groupId/recordings', canWatch, async (req, res) => {
    if (!proofBundles) return res.status(503).json({ error: 'recordings_unavailable' });
    try {
      const view = await proofBundles.readGroup(req.principal!.orgId, req.params.groupId);
      if (!view) return res.status(404).json({ error: 'unknown session group' });
      res.json(view);
    } catch (err: any) {
      if (err instanceof MarkError) return res.status(err.status).json({ error: err.code });
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/:groupId/proof-bundle', canWatch, async (req, res) => {
    if (!proofBundles) return res.status(503).json({ error: 'proof_bundles_unavailable' });
    await proofBundles.serve(req, res, { groupId: req.params.groupId });
  });

  router.post('/:groupId/renew', canCreate, async (req, res) => {
    try {
      if (!(await mayAct(req, res))) return;
      const expiresAt = await sessions.renewGroup(
        req.params.groupId,
        req.principal!.orgId,
        optionalNumber(req.body?.ttlMs),
      );
      if (!expiresAt) return res.status(409).json({ error: 'leases are no longer held' });
      res.json({ groupId: req.params.groupId, expiresAt });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/:groupId', canCreate, async (req, res) => {
    try {
      if (!(await mayAct(req, res))) return;
      const result = req.query.result === 'failed' ? 'failed' : 'success';
      const reason = typeof req.query.reason === 'string' ? req.query.reason : 'ended_by_client';
      const ended = await sessions.endGroup(
        req.params.groupId,
        req.principal!.orgId,
        reason,
        result,
      );
      res.status(ended ? 204 : 404).end();
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
