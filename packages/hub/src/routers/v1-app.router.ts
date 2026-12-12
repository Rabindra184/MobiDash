import { Router } from 'express';
import type { Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import {
  APP_ACTIONS,
  AppLibraryError,
  type AppAction,
  type AppLibraryService,
} from '../apps/AppLibraryService';

const log = createLogger('AppRouter');

const one = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function answerError(res: Response, err: unknown, what: string): void {
  if (err instanceof AppLibraryError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    return;
  }
  log.error(`${what} failed: ${(err as Error)?.message ?? err}`);
  res.status(500).json({ error: 'internal error' });
}

/**
 * The organisation's app library (XEN-111). Mounted at /xenon/api/v1/apps.
 *
 *   GET    /                         list (platform, packageId, limit, after)   artifacts:read
 *   GET    /:appId                   one app                                     artifacts:read
 *   GET    /:appId/download          { url, expiresAt }, a short-lived signed GET artifacts:read
 *   POST   /uploads                  { fileName, sizeBytes, sha256 } → presigned PUT  apps:manage
 *   POST   /uploads/:uploadId/complete   verify, parse, add to the library        apps:manage
 *   DELETE /:appId                   remove it and its file                      apps:manage
 *   POST   /:appId/{install|uninstall|launch|terminate}  { sessionId }          devices:control
 *
 * Device actions run on the device the session holds and are bound to the session's creator like
 * every other session action (`auth/sessionOwnership.ts`). Another organisation's app, upload or
 * session is 404, like an unknown id.
 */
export function makeV1AppRouter(apps: AppLibraryService): Router {
  const router = Router();
  const canRead = requirePermission('artifacts:read');
  const canManage = requirePermission('apps:manage');
  const canControl = requirePermission('devices:control');

  router.get('/', canRead, async (req, res) => {
    const platform = one(req.query.platform);
    if (platform !== undefined && platform !== 'android' && platform !== 'ios') {
      return res.status(400).json({ error: 'platform must be android or ios' });
    }
    const rawLimit = one(req.query.limit);
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      return res.status(400).json({ error: 'limit must be from 1 to 200' });
    }
    try {
      const items = await apps.list(
        req.principal!.orgId,
        {
          platform,
          packageId: one(req.query.packageId),
          limit,
          after: one(req.query.after),
        },
        req.principal!,
      );
      res.json({ items, next: items.length === (limit ?? 50) ? items[items.length - 1].id : null });
    } catch (err) {
      answerError(res, err, 'listing apps');
    }
  });

  router.post('/uploads', canManage, async (req, res) => {
    const body = req.body ?? {};
    try {
      const started = await apps.startUpload(req.principal!, {
        fileName: body.fileName,
        sizeBytes: body.sizeBytes,
        sha256: typeof body.sha256 === 'string' ? body.sha256 : '',
        teamId: body.teamId,
      });
      res.set('Cache-Control', 'no-store');
      if (started.status === 'exists')
        return res.status(200).json({ app: started.app, upload: null });
      // The URL is a bearer secret for its lifetime: returned, never logged.
      res.status(201).json({
        uploadId: started.uploadId,
        upload: { ...started.upload, expiresAt: started.upload.expiresAt.toISOString() },
      });
    } catch (err) {
      answerError(res, err, 'starting an upload');
    }
  });

  router.post('/uploads/:uploadId/complete', canManage, async (req, res) => {
    try {
      const done = await apps.completeUpload(req.principal!, req.params.uploadId);
      res.status(done.created ? 201 : 200).json({ app: done.app });
    } catch (err) {
      answerError(res, err, 'completing an upload');
    }
  });

  router.get('/:appId', canRead, async (req, res) => {
    try {
      const app = await apps.get(req.principal!.orgId, req.params.appId, req.principal!);
      if (!app) return res.status(404).json({ error: 'not_found', message: 'app not found' });
      res.json(app);
    } catch (err) {
      answerError(res, err, 'reading an app');
    }
  });

  router.get('/:appId/download', canRead, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const signed = await apps.downloadUrl(req.principal!.orgId, req.params.appId, req.principal!);
      if (!signed) return res.status(404).json({ error: 'not_found', message: 'app not found' });
      res.json({ url: signed.url, expiresAt: signed.expiresAt.toISOString() });
    } catch (err) {
      answerError(res, err, 'signing an app download');
    }
  });

  router.delete('/:appId', canManage, async (req, res) => {
    try {
      const deleted = await apps.delete(req.principal!, req.params.appId);
      if (!deleted) return res.status(404).json({ error: 'not_found', message: 'app not found' });
      res.status(204).end();
    } catch (err) {
      answerError(res, err, 'deleting an app');
    }
  });

  for (const action of APP_ACTIONS) {
    router.post(`/:appId/${action}`, canControl, async (req, res) => {
      const sessionId = one(req.body?.sessionId);
      if (!sessionId) return res.status(400).json({ error: 'sessionId is required' });
      try {
        const done = await apps.act(
          req.principal!,
          action as AppAction,
          req.params.appId,
          sessionId,
        );
        res.json({
          appId: done.app.id,
          packageId: done.app.packageId,
          sessionId,
          udid: done.udid,
          action,
          result: done.result,
        });
      } catch (err) {
        answerError(res, err, `app ${action}`);
      }
    });
  }

  return router;
}
