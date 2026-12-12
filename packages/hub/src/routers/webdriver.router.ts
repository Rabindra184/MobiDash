import { createLogger } from '@xenon-device-management/core';
import express, { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import type { PrincipalResolver, ResolveOutcome } from '../auth/PrincipalResolver';
import { extractCredential } from '../auth/credentials';
import { clientAddressOf } from '../auth/ipAllowlist';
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
 *
 * A session created with a WebDriver token is also answered an address of its own,
 * `/wd/hub/direct/<secret>/session/<id>`, since the agent's client sends the token with the create
 * only (`automation/commandAddress.ts`). `publicUrl` is the origin that address is built on.
 */
export function makeWebDriverRouter(
  automation: AutomationService,
  resolver: PrincipalResolver,
  csrfTokens?: CsrfTokenSource,
  publicUrl?: string | null,
): Router {
  const router = Router();
  const csrf = csrfTokens
    ? csrfGuard(csrfTokens, {
        refuse: (res, status, message) =>
          send(res, webdriverError(status, 'unknown error', message)),
      })
    : undefined;
  router.use(express.json({ limit: '64mb', type: () => true }));

  // A command address is taken apart before anything reads the path: the routes below, and every
  // log line, see `/session/<id>/...` and never the secret.
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!/^\/direct(\/|$)/i.test(req.path)) return next();
    const parts = /^\/direct\/([^/]+)(\/.*)$/.exec(req.path);
    if (!parts) return send(res, noSuchAddress());
    const [, secret, path] = parts;
    req.url = path + req.url.slice(req.path.length);
    // A caller who sends a credential is judged by it, as anywhere else; a cookie is not one here.
    const sent = extractCredential(req);
    if (sent && sent.kind !== 'cookie') return next();
    // The secret alone opens commands on its session: never a create, never anything else.
    const named = /^\/session\/([^/]+)/.exec(path)?.[1];
    const appiumId = named ? safeDecode(named) : null;
    const token = appiumId === null ? null : automation.commandToken(secret, appiumId);
    if (!token) return send(res, noSuchAddress());
    res.locals.commandToken = token;
    next();
  });

  const resolve = (req: Request, res: Response): Promise<ResolveOutcome> => {
    const token: string | undefined = res.locals.commandToken;
    if (!token) return resolver.resolveRequestOutcome(req);
    const address = clientAddressOf(req);
    return resolver.resolveOutcome({
      kind: 'webdriver_token',
      token,
      ...(address ? { address } : {}),
    });
  };

  router.use((req: Request, res: Response, next: NextFunction) => {
    resolve(req, res)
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
      const reply = await automation.newSession(req.principal!, req.body, {
        clientRequestId: clientRequestIdOf(req.headers),
        traceparent: req.headers.traceparent,
        tracestate: req.headers.tracestate,
      });
      send(res, withCommandAddress(req, reply));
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

  /**
   * Adds the command address to a create made with a WebDriver token. On the answer only: nothing
   * the Hub stores holds the secret.
   */
  function withCommandAddress(req: Request, reply: WebDriverReply): WebDriverReply {
    const credential = extractCredential(req);
    if (reply.status !== 200 || credential?.kind !== 'webdriver_token') return reply;
    const parsed = JSON.parse(reply.body);
    const { sessionId, capabilities } = parsed?.value ?? {};
    if (typeof sessionId !== 'string' || !capabilities) return reply;
    const origin = originOf(publicUrl) ?? originOf(`${req.protocol}://${req.get('host') ?? ''}`);
    const secret = origin ? automation.commandAddress(sessionId, credential.token) : null;
    if (!origin || !secret) return reply;
    Object.assign(capabilities, {
      'appium:directConnectProtocol': origin.protocol.slice(0, -1),
      'appium:directConnectHost': origin.hostname,
      'appium:directConnectPort': Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)),
      'appium:directConnectPath': `${req.baseUrl}/direct/${secret}`,
    });
    return { ...reply, body: JSON.stringify(parsed) };
  }

  return router;
}

function originOf(url: string | null | undefined): URL | null {
  try {
    return url ? new URL(new URL(url).origin) : null;
  } catch {
    return null;
  }
}

function safeDecode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** The same answer for a wrong secret, another session's and an ended one. */
const noSuchAddress = () =>
  webdriverError(404, 'invalid session id', 'No active session at this address');

function send(res: Response, reply: WebDriverReply): void {
  // X-Xenon-Command-Id and X-Xenon-Session-Id: what to quote when reporting a failure.
  for (const [name, value] of Object.entries(reply.headers ?? {})) res.setHeader(name, value);
  res.status(reply.status).type('application/json; charset=utf-8').send(reply.body);
}
