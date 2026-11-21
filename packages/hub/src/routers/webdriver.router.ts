import express, { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import { safeEqual } from '../node-gateway/NodeGateway';
import type { AutomationService, WebDriverReply } from '../automation/AutomationService';
import { webdriverError } from '../automation/AutomationService';

/**
 * W3C WebDriver endpoint for Appium clients, mounted at /wd/hub. Point a test's remote URL at
 * http://<hub>/wd/hub; authenticate with the X-Xenon-API-Key header or, since most clients
 * cannot set headers, basic auth with the API key as password (http://xenon:<key>@hub/wd/hub).
 */
export function makeWebDriverRouter(automation: AutomationService, apiKey: string | null): Router {
  const router = Router();
  router.use(express.json({ limit: '64mb', type: () => true }));

  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!apiKey) return next();
    const header = req.headers['x-xenon-api-key'];
    if (typeof header === 'string' && safeEqual(header, apiKey)) return next();
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString();
      const password = decoded.slice(decoded.indexOf(':') + 1);
      if (safeEqual(password, apiKey)) return next();
    }
    send(res, webdriverError(401, 'invalid argument', 'Missing or wrong Xenon API key'));
  });

  router.get('/status', (_req, res) => {
    res.json({ value: { ready: true, message: 'Xenon Hub WebDriver endpoint' } });
  });

  router.post('/session', async (req, res) => {
    try {
      send(res, await automation.newSession(req.body));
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
      send(res, await automation.command(method, decodeURIComponent(id), rest, body));
    } catch (err: any) {
      send(res, webdriverError(500, 'unknown error', err.message));
    }
  });

  return router;
}

function send(res: Response, reply: WebDriverReply): void {
  res.status(reply.status).type('application/json; charset=utf-8').send(reply.body);
}
