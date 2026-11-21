import { createLogger } from '@xenon/core';
import express, { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import type { AutomationService, WebDriverReply } from '../automation/AutomationService';
import { webdriverError } from '../automation/AutomationService';

const log = createLogger('WebDriverRouter');

/**
 * W3C WebDriver endpoint for Appium clients, mounted at /wd/hub. Point a test's remote URL at
 * http://<hub>/wd/hub; authenticate with the X-Xenon-API-Key header, a Bearer token or, since most
 * clients cannot set headers, basic auth with the API key as password (http://xenon:<key>@hub/wd/hub).
 */
export function makeWebDriverRouter(
  automation: AutomationService,
  resolver: PrincipalResolver,
): Router {
  const router = Router();
  router.use(express.json({ limit: '64mb', type: () => true }));

  router.use((req: Request, res: Response, next: NextFunction) => {
    resolver
      .resolveRequest(req)
      .then((principal) => {
        if (!principal) {
          return send(
            res,
            webdriverError(401, 'invalid argument', 'Missing or wrong Xenon API key'),
          );
        }
        req.principal = principal;
        next();
      })
      .catch((err: Error) => {
        log.error(`Authentication unavailable: ${err?.message ?? 'unknown error'}`);
        send(res, webdriverError(503, 'unknown error', 'Authentication unavailable'));
      });
  });

  router.get('/status', (_req, res) => {
    res.json({ value: { ready: true, message: 'Xenon Hub WebDriver endpoint' } });
  });

  router.post('/session', async (req, res) => {
    try {
      send(res, await automation.newSession(req.principal!, req.body));
    } catch (err: any) {
      send(res, webdriverError(500, 'session not created', err.message));
    }
  });

  router.all(/^\/session\/([^/]+)(\/.*)?$/, async (req, res) => {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      return send(res, webdriverError(405, 'unknown method', `${method} is not supported`));
    }
    const [, id, rest = ''] = /^\/session\/([^/]+)(\/.*)?$/.exec(req.path)!;
    try {
      const body = method === 'POST' ? JSON.stringify(req.body ?? {}) : undefined;
      send(
        res,
        await automation.command(req.principal!, method, decodeURIComponent(id), rest, body),
      );
    } catch (err: any) {
      send(res, webdriverError(500, 'unknown error', err.message));
    }
  });

  return router;
}

function send(res: Response, reply: WebDriverReply): void {
  res.status(reply.status).type('application/json; charset=utf-8').send(reply.body);
}
