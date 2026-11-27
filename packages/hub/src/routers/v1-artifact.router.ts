import { Router } from 'express';
import { createLogger } from '@xenon/core';
import { requirePermission } from '../auth/middleware';
import type { TeamVisibility } from '../teams/TeamVisibility';
import {
  ARTIFACT_KINDS,
  hiddenKindsFor,
  ArtifactStorageUnavailable,
  type ArtifactKind,
  type ArtifactService,
} from '../artifacts/ArtifactService';

const log = createLogger('ArtifactRouter');

const one = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A network capture needs `devices:control` to read (docs/adr/0034). */
const hiddenFor = hiddenKindsFor;

/**
 * Artifacts of the caller's organisation (docs/adr/0012-artifact-storage.md). Mounted at
 * /xenon/api/v1/artifacts. Another organisation's artifact is 404, like an unknown id. Bytes are
 * never served here: `/download` hands out a short-lived signed URL to the object store.
 */
export function makeV1ArtifactRouter(
  artifacts: ArtifactService,
  visibility?: TeamVisibility,
): Router {
  const router = Router();
  router.use(requirePermission('artifacts:read'));

  router.get('/', async (req, res) => {
    const kind = one(req.query.kind);
    if (kind !== undefined && !ARTIFACT_KINDS.includes(kind as ArtifactKind)) {
      return res.status(400).json({ error: `kind must be one of ${ARTIFACT_KINDS.join(', ')}` });
    }
    const rawLimit = one(req.query.limit);
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      return res.status(400).json({ error: 'limit must be from 1 to 200' });
    }
    try {
      const p = req.principal!;
      const sessionId = one(req.query.sessionId);
      // A session hidden from the caller has no artifacts for them; without a session, what
      // hidden devices and teams hold is left out (ADR-0038).
      if (visibility && sessionId && (await visibility.sessionHidden(p, sessionId))) {
        return res.json({ items: [], next: null });
      }
      const excluded = visibility && !sessionId ? await visibility.artifactExclusions(p) : null;
      const items = await artifacts.list(req.principal!.orgId, {
        ...(excluded && { excludeDeviceIds: excluded.deviceIds, excludeIds: excluded.ids }),
        sessionId,
        deviceId: one(req.query.deviceId),
        kind,
        limit,
        after: one(req.query.after),
        hidden: hiddenFor(req.principal!),
      });
      res.json({ items, next: items.length === (limit ?? 50) ? items[items.length - 1].id : null });
    } catch (err: any) {
      log.error(`listing artifacts failed: ${err?.message ?? err}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.get('/:artifactId', async (req, res) => {
    try {
      const artifact = await artifacts.get(
        req.principal!.orgId,
        req.params.artifactId,
        hiddenFor(req.principal!),
      );
      if (!artifact || (await visibility?.artifactHidden(req.principal!, artifact))) {
        return res.status(404).json({ error: 'artifact not found' });
      }
      res.json(artifact);
    } catch (err: any) {
      log.error(`reading an artifact failed: ${err?.message ?? err}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  router.get('/:artifactId/download', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (visibility) {
        const seen = await artifacts.get(
          req.principal!.orgId,
          req.params.artifactId,
          hiddenFor(req.principal!),
        );
        if (seen && (await visibility.artifactHidden(req.principal!, seen))) {
          return res.status(404).json({ error: 'artifact not found' });
        }
      }
      const signed = await artifacts.downloadUrl(
        req.principal!.orgId,
        req.params.artifactId,
        hiddenFor(req.principal!),
      );
      if (!signed) return res.status(404).json({ error: 'artifact not found' });
      // The URL is a bearer secret for its lifetime: returned, never logged.
      res.json({ url: signed.url, expiresAt: signed.expiresAt.toISOString() });
    } catch (err: any) {
      if (err instanceof ArtifactStorageUnavailable) {
        return res.status(503).json({ error: 'artifact_storage_unavailable' });
      }
      log.error(`signing a download failed: ${err?.message ?? err}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  return router;
}
