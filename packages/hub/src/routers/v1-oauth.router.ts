import express, { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import cors from 'cors';
import {
  InvalidClientError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  OAuthError,
  ServerError,
  TooManyRequestsError,
  UnsupportedGrantTypeError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createLogger } from '@xenon-device-management/core';
import { SlidingWindowLimiter } from '../auth/SlidingWindowLimiter';
import { clientIp } from './auth.router';
import { ConsentError, type OAuthClient, type OAuthService } from '../oauth/OAuthService';
import {
  S256_CHALLENGE,
  addressPrefix,
  canonicalResource,
  redirectUriProblem,
  hubOrigin,
  mcpResourceUrl,
  offeredScopes,
  redirectUriMatches,
} from '../oauth/rules';

const log = createLogger('OAuthRouter');

type LimitedRoute = 'register' | 'authorize' | 'token' | 'revoke';

/**
 * How often one address may call each public route: the MCP SDK handlers' own defaults, counted
 * in this Hub process by the caller's address as `trust proxy` reads it.
 */
const LIMITS: Record<LimitedRoute, { limit: number; windowMs: number }> = {
  register: { limit: 20, windowMs: 60 * 60_000 },
  authorize: { limit: 100, windowMs: 15 * 60_000 },
  token: { limit: 50, windowMs: 15 * 60_000 },
  revoke: { limit: 50, windowMs: 15 * 60_000 },
};

export interface OAuthPublicDeps {
  oauth: OAuthService;
  publicUrl: string | null;
  /** Tests only: replaces a route's limiter. */
  limiters?: Partial<Record<LimitedRoute, Pick<SlidingWindowLimiter, 'take'>>>;
}

/** An OAuth error as JSON, with the status RFC 6749 gives it. */
function sendError(res: Response, err: unknown, what: string): void {
  const error = err instanceof OAuthError ? err : new ServerError('Internal Server Error');
  if (!(err instanceof OAuthError)) {
    // The message only: never the body, which holds codes, verifiers and tokens.
    log.error(`${what} failed: ${(err as Error)?.message ?? err}`);
  }
  res.setHeader('Cache-Control', 'no-store');
  let status = 400;
  if (error instanceof ServerError) status = 500;
  else if (error instanceof TooManyRequestsError) {
    status = 429;
    res.setHeader('Retry-After', '60');
  } else if (error instanceof InvalidClientError) status = 401;
  res.status(status).json(error.toResponseObject());
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The public routes of agent sign-in (docs/adr/0045), mounted at `/xenon/api/v1/oauth` before the
 * authentication guard, next to `POST /auth/login`: an agent has no credential but its PKCE
 * verifier, and its calls carry no cookie or CSRF header. Each is limited per client address.
 *
 *   POST /register    RFC 7591: a public client, `{ redirect_uris, client_name? }`
 *   GET  /authorize   checks the client, redirect URI, PKCE S256 and resource, writes a consent
 *                     request and sends the browser to the dashboard's consent page. Every error is
 *                     answered here (400), never by a redirect to the agent: before a person has
 *                     consented, the Hub sends a browser only to its own pages (RFC 9700 §4.11.2).
 *   POST /token       authorization_code (with code_verifier) and refresh_token, form-encoded
 *   POST /revoke      RFC 7009, form-encoded; always 200
 *
 * Register, token and revoke answer any origin (browser-based MCP clients); they read no cookie.
 */
export function makeOAuthPublicRouter(deps: OAuthPublicDeps): Router {
  const { oauth, publicUrl } = deps;
  const router = Router();
  const limiters = Object.fromEntries(
    (Object.keys(LIMITS) as LimitedRoute[]).map((route) => [
      route,
      deps.limiters?.[route] ?? new SlidingWindowLimiter(LIMITS[route]),
    ]),
  ) as Record<LimitedRoute, Pick<SlidingWindowLimiter, 'take'>>;
  const limit =
    (route: LimitedRoute): RequestHandler =>
    (req, res, next) => {
      // By network, not address: one host usually holds a whole IPv6 /64.
      const gate = limiters[route].take(`oauth:${route}:${addressPrefix(clientIp(req))}`);
      if (gate.allowed) return next();
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(429)
        .json(new TooManyRequestsError('Too many requests from this address').toResponseObject());
    };
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const anyOrigin = cors();
  const resourceOf = (req: Request) => mcpResourceUrl(hubOrigin(req, publicUrl));
  const isThisHub = (req: Request, value: string) =>
    canonicalResource(value) !== null &&
    canonicalResource(value) === canonicalResource(resourceOf(req));

  router.use('/register', anyOrigin);
  router.post('/register', limit('register'), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    oauth
      .registerClient(
        { redirect_uris: body.redirect_uris, client_name: body.client_name },
        clientIp(req),
      )
      .then((client) => res.status(201).json(client))
      .catch((err) => sendError(res, err, 'client registration'));
  });

  router.get('/authorize', limit('authorize'), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    void (async () => {
      const q = req.query as Record<string, unknown>;
      const client = await oauth.getClient(q.client_id);
      if (!client) throw new InvalidClientError('Invalid client_id');
      const asked = str(q.redirect_uri);
      let redirectUri: string;
      if (asked !== undefined) {
        // The registration's rules apply to the URI asked for too, not only to the registered one.
        const problem = redirectUriProblem(asked);
        if (problem) throw new InvalidRequestError(`redirect_uri ${problem}`);
        if (!client.redirect_uris.some((r) => redirectUriMatches(asked, r))) {
          throw new InvalidRequestError('Unregistered redirect_uri');
        }
        redirectUri = asked;
      } else if (client.redirect_uris.length === 1) {
        redirectUri = client.redirect_uris[0];
      } else {
        throw new InvalidRequestError('redirect_uri must be given: the client has several');
      }
      if (q.response_type !== 'code') throw new InvalidRequestError('response_type must be code');
      if (q.code_challenge_method !== 'S256') {
        throw new InvalidRequestError('code_challenge_method must be S256');
      }
      const challenge = str(q.code_challenge);
      if (!challenge || !S256_CHALLENGE.test(challenge)) {
        throw new InvalidRequestError('code_challenge must be an S256 challenge');
      }
      for (const name of ['scope', 'state', 'resource']) {
        if (q[name] !== undefined && typeof q[name] !== 'string') {
          throw new InvalidRequestError(`${name} may be given once`);
        }
      }
      const state = str(q.state);
      if (state !== undefined && state.length > 1000) {
        throw new InvalidRequestError('state is too long');
      }
      const resource = str(q.resource);
      if (resource !== undefined && !isThisHub(req, resource)) {
        throw new InvalidTargetError(
          `resource must be this Hub's MCP endpoint, ${resourceOf(req)}`,
        );
      }
      const requested = (str(q.scope) ?? '').split(' ').filter(Boolean);
      const scopes = offeredScopes(requested);
      if (scopes.length === 0) {
        throw new InvalidScopeError('None of the scopes asked for are offered by this Hub');
      }
      const id = await oauth.beginAuthorization({
        clientId: client.client_id,
        redirectUri,
        codeChallenge: challenge,
        scopes,
        ...(state !== undefined && { state }),
        resource: canonicalResource(resource ?? resourceOf(req))!,
        redirectUriGiven: asked !== undefined,
        address: clientIp(req),
      });
      // A path, so the browser stays on the host it reached the Hub at; the page's own requests
      // carry the sign-in cookie, and a signed-out visitor signs in there first.
      res.redirect(302, `/xenon/#/oauth/consent/${id}`);
    })().catch((err) => sendError(res, err, 'authorize'));
  });

  /** The client a form names: every client is public, so its id is all there is. */
  const clientOf = async (req: Request): Promise<OAuthClient> => {
    const client = await oauth.getClient((req.body ?? {}).client_id);
    if (!client) throw new InvalidClientError('Invalid client_id');
    return client;
  };

  router.use('/token', anyOrigin);
  router.post('/token', limit('token'), form, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    void (async () => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const client = await clientOf(req);
      const resource = str(body.resource);
      if (resource !== undefined && !isThisHub(req, resource)) {
        throw new InvalidTargetError(
          `resource must be this Hub's MCP endpoint, ${resourceOf(req)}`,
        );
      }
      switch (body.grant_type) {
        case 'authorization_code': {
          const code = str(body.code);
          if (!code) throw new InvalidRequestError('code is required');
          if (typeof body.code_verifier !== 'string') {
            throw new InvalidRequestError('code_verifier is required');
          }
          const tokens = await oauth.exchangeCode(
            client,
            code,
            body.code_verifier,
            str(body.redirect_uri),
            resource,
          );
          res.status(200).json(tokens);
          return;
        }
        case 'refresh_token': {
          const refresh = str(body.refresh_token);
          if (!refresh) throw new InvalidRequestError('refresh_token is required');
          const scope = str(body.scope);
          const tokens = await oauth.exchangeRefresh(
            client,
            refresh,
            scope === undefined ? undefined : scope.split(' '),
          );
          res.status(200).json(tokens);
          return;
        }
        default:
          throw new UnsupportedGrantTypeError(
            'grant_type must be authorization_code or refresh_token',
          );
      }
    })().catch((err) => sendError(res, err, 'token'));
  });

  router.use('/revoke', anyOrigin);
  router.post('/revoke', limit('revoke'), form, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    void (async () => {
      const client = await clientOf(req);
      const token = str((req.body ?? {}).token);
      if (!token) throw new InvalidRequestError('token is required');
      await oauth.revokeToken(client, token);
      res.status(200).json({});
    })().catch((err) => sendError(res, err, 'revoke'));
  });

  return router;
}

/** Consent and grant routes' refusals of a request that is not theirs: one answer for all. */
const NOT_FOUND = { error: 'not_found' };

/**
 * The signed-in routes of agent sign-in, mounted at `/xenon/api/v1/oauth` behind the
 * authentication and CSRF guards.
 *
 *   GET    /consent/:authorizationId   what the consent page shows (binds the request to the
 *                                      person and organisation that opens it first)
 *   POST   /consent/:authorizationId   `{ allow }` once; answers `{ redirectTo }`
 *   GET    /grants                     the caller's own live agent sign-ins here
 *   DELETE /grants/:grantId            the caller's own, or any here with `members:manage`
 *
 * Consent is the person's, in their browser: the dashboard cookie only (with `X-Xenon-CSRF` on the
 * POST), never a key, so a key (a team-limited one included) can never mint a grant. A request
 * another person opened, another organisation's, an answered or expired one, and one that never
 * existed all answer the same 404.
 */
export function makeOAuthRouter(oauth: OAuthService): Router {
  const router = Router();

  const handle =
    (what: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    (req: Request, res: Response, _next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      fn(req, res).catch((err) => {
        if (err instanceof ConsentError) {
          res.status(403).json({ error: err.code, message: err.message });
          return;
        }
        log.error(`${what} failed: ${(err as Error)?.message ?? err}`);
        res.status(500).json({ error: 'internal' });
      });
    };

  router.get(
    '/consent/:authorizationId',
    handle('read a consent request', async (req, res) => {
      const view = await oauth.openConsent(req.params.authorizationId, req.principal!);
      if (!view) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      res.json(view);
    }),
  );

  router.post(
    '/consent/:authorizationId',
    handle('answer a consent request', async (req, res) => {
      const allow = (req.body ?? {}).allow;
      if (typeof allow !== 'boolean') {
        res
          .status(400)
          .json({ error: 'invalid_request', message: '`allow` must be true or false' });
        return;
      }
      const answer = await oauth.answerConsent(req.params.authorizationId, req.principal!, allow);
      if (!answer) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      res.json(answer);
    }),
  );

  router.get(
    '/grants',
    handle('list agent sign-ins', async (req, res) => {
      res.json({ items: await oauth.listGrants(req.principal!) });
    }),
  );

  router.delete(
    '/grants/:grantId',
    handle('revoke an agent sign-in', async (req, res) => {
      if (!(await oauth.revokeGrantFor(req.principal!, req.params.grantId))) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      res.status(204).end();
    }),
  );

  return router;
}
