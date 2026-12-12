import { pipeline } from 'node:stream';
import { Router } from 'express';
import { createLogger } from '@xenon-device-management/core';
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

/**
 * The largest network capture `/har` streams. A HAR is read whole into the browser's memory to
 * be shown; a larger one is still there through `/download`.
 */
export const HAR_MAX_BYTES = 50 * 1024 * 1024;
/** How much of a device log's end `/log` returns: enough for the minutes before a failure. */
export const LOG_TAIL_BYTES = 2 * 1024 * 1024;

/**
 * The end of a log read from byte `from` on, starting at a whole line: unless the read began at
 * the start, everything up to the first newline (a partial line, maybe a split character) goes.
 */
export function cutAtLine(bytes: Buffer, from: number): { text: string; from: number } {
  if (from === 0) return { text: bytes.toString('utf8'), from };
  const nl = bytes.indexOf(0x0a);
  if (nl < 0) return { text: bytes.toString('utf8'), from };
  return { text: bytes.subarray(nl + 1).toString('utf8'), from: from + nl + 1 };
}

/** A network capture needs `devices:control` to read (docs/adr/0034). */
const hiddenFor = hiddenKindsFor;

/**
 * Artifacts of the caller's organisation (docs/adr/0012-artifact-storage.md). Mounted at
 * /xenon/api/v1/artifacts. Another organisation's artifact is 404, like an unknown id. Bytes are
 * served here for two kinds only, so the dashboard can show them, since a browser may not read the
 * store's signed URLs (no CORS): `/har` streams a network capture (at most `HAR_MAX_BYTES`) and
 * `/log` returns a device log's last `LOG_TAIL_BYTES`. Every other artifact is fetched through
 * `/download`, a short-lived signed URL to the object store.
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

  // A network capture's HAR, through the Hub (docs/adr/0034). The same rules as `/download`:
  // `devices:control` (hiddenKindsFor), the organisation, and team visibility; anything else
  // answers 404 exactly as an unknown id, so the route tells nobody what exists.
  router.get('/:artifactId/har', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const p = req.principal!;
    const hidden = hiddenFor(p);
    try {
      const seen = await artifacts.get(p.orgId, req.params.artifactId, hidden);
      if (!seen || seen.kind !== 'network_capture' || (await visibility?.artifactHidden(p, seen))) {
        return res.status(404).json({ error: 'artifact not found' });
      }
      if (seen.sizeBytes > HAR_MAX_BYTES) {
        return res.status(413).json({
          error: 'too_large',
          message: `the capture is over ${HAR_MAX_BYTES / 1024 / 1024} MiB; download it instead`,
        });
      }
      const body = await artifacts.open(p.orgId, req.params.artifactId, hidden);
      if (!body) return res.status(404).json({ error: 'artifact not found' });
      res.status(200);
      res.type('application/json');
      res.set('Content-Length', String(seen.sizeBytes));
      res.set('X-Content-Type-Options', 'nosniff');
      // pipeline, not pipe: a reader who leaves early also stops the read from the store.
      pipeline(body, res, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          log.error(`streaming a capture failed: ${err.message}`);
        }
      });
    } catch (err: any) {
      if (err instanceof ArtifactStorageUnavailable) {
        return res.status(503).json({ error: 'artifact_storage_unavailable' });
      }
      log.error(`reading a capture failed: ${err?.message ?? err}`);
      if (!res.headersSent) res.status(502).json({ error: 'artifact_store_unreachable' });
    }
  });

  // A device log's end as text, through the Hub (docs/adr/0026), for the dashboard's log viewer.
  // `artifacts:read` like the log's download; another kind, or one the caller may not see,
  // answers 404 as an unknown id does. `X-Xenon-Log-Size` is the whole log and
  // `X-Xenon-Log-From` where the returned text starts in it (0: nothing was left out).
  router.get('/:artifactId/log', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const p = req.principal!;
    try {
      const seen = await artifacts.get(p.orgId, req.params.artifactId, hiddenFor(p));
      if (!seen || seen.kind !== 'device_log' || (await visibility?.artifactHidden(p, seen))) {
        return res.status(404).json({ error: 'artifact not found' });
      }
      const tail = await artifacts.readTail(
        p.orgId,
        req.params.artifactId,
        'device_log',
        LOG_TAIL_BYTES,
        hiddenFor(p),
      );
      if (!tail) return res.status(404).json({ error: 'artifact not found' });
      const { text, from } = cutAtLine(tail.bytes, tail.from);
      res.set('X-Xenon-Log-Size', String(tail.size));
      res.set('X-Xenon-Log-From', String(from));
      res.set('X-Content-Type-Options', 'nosniff');
      res.type('text/plain; charset=utf-8').send(text);
    } catch (err: any) {
      if (err instanceof ArtifactStorageUnavailable) {
        return res.status(503).json({ error: 'artifact_storage_unavailable' });
      }
      log.error(`reading a device log failed: ${err?.message ?? err}`);
      if (!res.headersSent) res.status(502).json({ error: 'artifact_store_unreachable' });
    }
  });

  return router;
}
