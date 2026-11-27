import { Router } from 'express';
import { createLogger } from '@xenon/core';
import type { AuditSink } from '../audit/AuditService';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { describeFailedRequest, requirePermission } from '../auth/middleware';
import { can, type Permission, type Principal, type StreamGrant } from '../auth/principal';
import {
  OWN_TOKEN_TTL_MS,
  SHARE_TTL_DEFAULT_MS,
  SHARE_TTL_MAX_MS,
  SHARE_TTL_MIN_MS,
  type MintedVia,
  type StreamTokens,
} from '../auth/StreamTokens';

const log = createLogger('StreamTokenRouter');

const TARGETS = new Set<StreamGrant['target']>(['screen', 'control', 'video']);
const MAX_ID_LENGTH = 256;

export interface StreamTokenRouterDeps {
  db: any;
  tokens: StreamTokens;
  /** True when `XENON_API_KEY` is set: a bootstrap principal is then the key, else open dev mode. */
  bootstrapKeySet: boolean;
  /** XENON_PUBLIC_URL, for the share link; a relative link without it. */
  publicUrl?: string;
  /** Records each share link minted (`stream.share`, ADR-0014); never the token. */
  audit?: AuditSink;
  /** Team pools (ADR-0038): a device hidden from the caller is unknown here. */
  visibility?: TeamVisibility;
}

/**
 * What a new token stands on (ADR-0015): the key it was minted with; for a person, their browser
 * session (own token) or themselves (share link, which outlives signing out).
 */
function mintedVia(p: Principal, share: boolean, bootstrapKeySet: boolean): MintedVia | null {
  if (p.via === 'key' && p.keyId) return { kind: 'key', keyId: p.keyId };
  if (p.via === 'cookie' && p.actor.type === 'user') {
    if (share) return { kind: 'user' };
    return p.sessionId ? { kind: 'session', sessionId: p.sessionId } : null;
  }
  if (p.via === 'bootstrap') return bootstrapKeySet ? { kind: 'bootstrap' } : { kind: 'open' };
  return null;
}

const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;

/**
 * `POST /xenon/api/v1/stream-tokens`: mints a view-only stream token (ADR-0015). Body:
 * `{target: 'screen', udid}` (a v1 device of the caller's organisation), `{target: 'control',
 * udid}` or `{target: 'video', sessionId}` (legacy, `legacy:access` only), and `share: true` with
 * an optional `ttlSeconds` for a share link (screen only, `streams:share`). The token is in the
 * body only, and never logged.
 */
export function makeStreamTokenRouter(deps: StreamTokenRouterDeps): Router {
  const router = Router();
  const base = (deps.publicUrl ?? '').replace(/\/+$/, '');

  router.post('/', requirePermission('streams:view'), async (req, res) => {
    try {
      const principal = req.principal!;
      const body = req.body ?? {};
      const target = body.target as StreamGrant['target'];
      if (!TARGETS.has(target)) {
        return res.status(400).json({ error: "target must be 'screen', 'control' or 'video'" });
      }
      if (body.share !== undefined && typeof body.share !== 'boolean') {
        return res.status(400).json({ error: 'share must be a boolean' });
      }
      const share = body.share === true;
      if (share && target !== 'screen') {
        return res.status(400).json({ error: "share links are for target 'screen' only" });
      }
      const needs: Permission[] = [];
      if (share) needs.push('streams:share');
      if (target !== 'screen') needs.push('legacy:access');
      for (const perm of needs) {
        if (!can(principal, perm)) {
          return res.status(403).json({ error: 'Forbidden', permission: perm });
        }
      }

      let ttlMs = OWN_TOKEN_TTL_MS;
      if (share) {
        if (body.ttlSeconds === undefined) ttlMs = SHARE_TTL_DEFAULT_MS;
        else if (typeof body.ttlSeconds !== 'number' || !Number.isInteger(body.ttlSeconds)) {
          return res.status(400).json({ error: 'ttlSeconds must be an integer' });
        } else {
          ttlMs = body.ttlSeconds * 1000;
          if (ttlMs < SHARE_TTL_MIN_MS || ttlMs > SHARE_TTL_MAX_MS) {
            return res.status(400).json({
              error: `ttlSeconds must be between ${SHARE_TTL_MIN_MS / 1000} and ${SHARE_TTL_MAX_MS / 1000}`,
            });
          }
        }
      } else if (body.ttlSeconds !== undefined) {
        return res.status(400).json({ error: 'ttlSeconds is for share links only' });
      }

      let grant: Omit<StreamGrant, 'expiresAt'>;
      if (target === 'video') {
        if (!isId(body.sessionId)) return res.status(400).json({ error: 'sessionId is required' });
        grant = { target, sessionId: body.sessionId, use: 'own' };
      } else {
        if (!isId(body.udid)) return res.status(400).json({ error: 'udid is required' });
        if (target === 'control') {
          grant = { target, udid: body.udid, use: 'own' };
        } else {
          // The same lookup the stream relay makes, in the caller's organisation only: another
          // organisation's device is unknown here.
          const device = await deps.db.device.findFirst({
            where: { udid: body.udid, nodeId: { not: null }, organizationId: principal.orgId },
            orderBy: { updatedAt: 'desc' },
            select: { id: true, udid: true },
          });
          if (!device || (await deps.visibility?.deviceHidden(principal, device.udid))) {
            return res.status(404).json({ error: 'Unknown device' });
          }
          grant = { target, deviceId: device.id, udid: device.udid, use: share ? 'share' : 'own' };
        }
      }

      const via = mintedVia(principal, share, deps.bootstrapKeySet);
      if (!via) return res.status(403).json({ error: 'This credential cannot mint stream tokens' });
      // Nothing outlives the credential that minted it: cut to what is left of a key or browser
      // session that expires (a share link of a person stands on the person, not the session).
      if (via.kind === 'key' || via.kind === 'session') {
        const until = principal.credentialExpiresAt;
        if (until !== undefined) {
          const left = until - Date.now() - 1_000;
          if (left < 1_000) return res.status(401).json({ error: 'Unauthorized' });
          ttlMs = Math.min(ttlMs, left);
        }
      }
      const { token, claims } = deps.tokens.mint(principal, via, grant, ttlMs);
      // A share link hands access to anyone holding it, so it is on the audit trail; an own token
      // only re-expresses access the caller already has.
      if (share) {
        await deps.audit?.record({
          orgId: principal.orgId,
          action: 'stream.share',
          target: { type: 'device', id: grant.deviceId! },
          detail: { udid: grant.udid ?? null, expiresAt: new Date(claims.exp).toISOString() },
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({
        token,
        target,
        share,
        expiresAt: new Date(claims.exp).toISOString(),
        ...(share ? { url: `${base}/xenon/#/watch/${token}` } : {}),
      });
    } catch (err) {
      log.error(
        `Minting a stream token failed for ${describeFailedRequest(req, res)}: ${(err as Error)?.message}`,
      );
      return res.status(500).json({ error: 'Internal error' });
    }
  });

  return router;
}
