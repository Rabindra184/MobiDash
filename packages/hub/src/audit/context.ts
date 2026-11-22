import { AsyncLocalStorage } from 'async_hooks';
import type * as http from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Principal } from '../auth/principal';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import type { AuditService } from './AuditService';

/**
 * Who acts, as an audit record names them. Never a credential: a key is named by its id. A `node`
 * is a Node agent acting on its own channel (enrollment, certificate pinning), named by its id.
 */
export interface AuditActor {
  type: 'user' | 'service_account' | 'bootstrap' | 'system' | 'anonymous' | 'node';
  id: string;
  keyId?: string | null;
}

/** The actor and address of the request (or other unit of work) that is running. */
export interface AuditContext {
  actor: AuditActor;
  ip: string | null;
  /**
   * The Hub's audit service, for the two middlewares that decide outcomes themselves
   * (`requirePermission`, the legacy guard). Services take their sink as a dependency instead.
   */
  sink?: AuditService;
}

export const SYSTEM_ACTOR: AuditActor = { type: 'system', id: 'hub' };
export const ANONYMOUS_ACTOR: AuditActor = { type: 'anonymous', id: 'anonymous' };

const storage = new AsyncLocalStorage<AuditContext>();

export function actorOf(
  p: Pick<Principal, 'actor'> & Partial<Pick<Principal, 'keyId'>>,
): AuditActor {
  return { type: p.actor.type, id: p.actor.id, keyId: p.keyId ?? null };
}

/** The context of the running request, if any. */
export function currentAuditContext(): AuditContext | undefined {
  return storage.getStore();
}

/** Runs `fn` with `ctx` as the audit context of everything it awaits. */
export function withAuditContext<T>(ctx: AuditContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The client's address: the socket's, or X-Forwarded-For's only when `trust proxy` is on. */
export function requestIp(req: Request): string | null {
  return req.ip || req.socket?.remoteAddress || null;
}

/**
 * The client address of a raw upgrade request, with the same one-hop rule as Express's
 * `trust proxy = 1`: the address the nearest proxy appended (the last X-Forwarded-For entry).
 */
export function upgradeIp(req: http.IncomingMessage, trustProxy: boolean): string | null {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const list = (Array.isArray(xff) ? xff.join(',') : (xff ?? '')).split(',');
    const last = list[list.length - 1]?.trim();
    if (last) return last;
  }
  return req.socket?.remoteAddress ?? null;
}

/**
 * Opens an audit context for the request: anonymous until `bindAuditPrincipal` (mounted after
 * `requireAuth`) names the principal. Mount first on every prefix that reaches a service.
 */
export function openAuditContext(sink?: AuditService): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    storage.run({ actor: ANONYMOUS_ACTOR, ip: requestIp(req), sink }, next);
  };
}

/** Names `req.principal` as the actor of the open context (or opens one). */
export const bindAuditPrincipal: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const ctx: AuditContext = {
    actor: req.principal ? actorOf(req.principal) : ANONYMOUS_ACTOR,
    ip: requestIp(req),
    sink: storage.getStore()?.sink,
  };
  storage.run(ctx, next);
};
