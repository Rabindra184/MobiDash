import { createLogger } from '@xenon/core';
import express, { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import {
  csrfGuard,
  describeFailedRequest,
  recordAddressDenied,
  type CsrfTokenSource,
} from '../auth/middleware';
import { can } from '../auth/principal';
import { bindAuditPrincipal } from '../audit/context';
import type { AutomationService, WebDriverReply } from '../automation/AutomationService';
import { webdriverError } from '../automation/AutomationService';
import { clientRequestIdOf } from '../automation/CommandTimeline';

const log = createLogger('WebDriverRouter');

/**
 * W3C WebDriver endpoint for Appium clients, mounted at /wd/hub. Point a test's remote URL at
 * http://<hub>/wd/hub; authenticate with the X-Xenon-API-Key header, a Bearer token or, since most
 * clients cannot set headers, basic auth with the API key as password (http://xenon:<key>@hub/wd/hub).
 *
 * The caller is resolved again on every request, never cached per WebDriver session, so a revoked
 * key gets 401 on its next command. Opening a session and sending commands to one both need
 * `sessions:create`; a session of another organisation answers 404 (AutomationService.command).
 */
export function makeWebDriverRouter(
  automation: AutomationService,
  resolver: PrincipalResolver,
  csrfTokens?: CsrfTokenSource,
): Router {
  const router = Router();
  const csrf = csrfTokens
    ? csrfGuard(csrfTokens, {
        refuse: (res, status, message) =>
          send(res, webdriverError(status, 'unknown error', message)),
      })
    : undefined;
  router.use(express.json({ limit: '64mb', type: () => true }));

  router.use((req: Request, res: Response, next: NextFunction) => {
    resolver
      .resolveRequestOutcome(req)
      .then((outcome) => {
        if (outcome.denied) {
          recordAddressDenied(req, outcome.orgId, '/wd/hub');
          return send(
            res,
            webdriverError(403, 'unknown error', 'This organisation does not allow your address'),
          );
        }
        const principal = outcome.principal;
        if (!principal) {
          return send(
            res,
            webdriverError(401, 'invalid argument', 'Missing or wrong Xenon API key'),
          );
        }
        req.principal = principal;
        // The session cookie (Path=/) reaches this endpoint too, and the body parser accepts any
        // content type, so a same-site text/plain form POST would get through on the cookie
        // alone: cookie callers need X-Xenon-CSRF on POST/DELETE, refused WebDriver-style.
        if (principal.via === 'cookie' && csrf) return csrf(req, res, next);
        next();
      })
      .catch((err: Error) => {
        const where = describeFailedRequest(req, res);
        log.error(`Authentication unavailable for ${where}: ${err?.message ?? 'unknown error'}`);
        send(res, webdriverError(503, 'unknown error', 'Authentication unavailable'));
      });
  });

  // Session creation and ends are audited with this caller as the actor.
  router.use(bindAuditPrincipal);

  const canDrive = (req: Request, res: Response, next: NextFunction) => {
    if (can(req.principal!, 'sessions:create')) return next();
    send(res, webdriverError(403, 'unknown error', 'Forbidden: needs permission sessions:create'));
  };

  router.get('/status', (_req, res) => {
    res.json({ value: { ready: true, message: 'Xenon Hub WebDriver endpoint' } });
  });

  router.post('/session', canDrive, async (req, res) => {
    try {
      send(
        res,
        await automation.newSession(req.principal!, req.body, {
          clientRequestId: clientRequestIdOf(req.headers),
          traceparent: req.headers.traceparent,
          tracestate: req.headers.tracestate,
        }),
      );
    } catch (err: any) {
      send(res, webdriverError(500, 'session not created', err.message));
    }
  });

  router.all(/^\/session\/([^/]+)(\/.*)?$/, canDrive, async (req, res) => {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      return send(res, webdriverError(405, 'unknown method', `${method} is not supported`));
    }
    const [, id, rest = ''] = /^\/session\/([^/]+)(\/.*)?$/.exec(req.path)!;
    // A client that hangs up before its answer stops an autowait from asking the device again.
    const hungUp = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) hungUp.abort();
    });
    try {
      const body = method === 'POST' ? JSON.stringify(req.body ?? {}) : undefined;
      send(
        res,
        await automation.command(req.principal!, method, decodeURIComponent(id), rest, body, {
          clientRequestId: clientRequestIdOf(req.headers),
          traceparent: req.headers.traceparent,
          tracestate: req.headers.tracestate,
          signal: hungUp.signal,
        }),
      );
    } catch (err: any) {
      send(res, webdriverError(500, 'unknown error', err.message));
    }
  });

  return router;
}

function send(res: Response, reply: WebDriverReply): void {
  // X-Xenon-Command-Id and X-Xenon-Session-Id: what to quote when reporting a failure.
  for (const [name, value] of Object.entries(reply.headers ?? {})) res.setHeader(name, value);
  res.status(reply.status).type('application/json; charset=utf-8').send(reply.body);
}
