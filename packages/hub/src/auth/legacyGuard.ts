import type { RequestHandler } from 'express';
import { maskedPath, requirePermission } from './middleware';
import { currentAuditContext } from '../audit/context';

/**
 * Paths under /xenon/api (as seen by a handler mounted on that prefix, so without it) that are
 * organisation-scoped and take their own role permissions. Everything else needs `legacy:access`
 * (platform admins): the legacy routes are gone, so that is now only unknown paths, and a router
 * added later outside these prefixes is restricted by default.
 */
const EXEMPT: RegExp[] = [
  /^\/v1(\/|$)/,
  /^\/reservation(\/|$)/,
  // The plugin's SDK lease routes (ADR-0030): the same organisation-scoped router as /v1/sdk.
  /^\/sdk\/(leases|version)(\/|$)/,
  // The plugin's self-healing routes (ADR-0031): the same organisation-scoped router as /v1/healing.
  /^\/healing(\/|$)/,
];

const legacyAccess = requirePermission('legacy:access');

/**
 * Mount right after `requireAuth` on `/xenon/api`. A platform admin's use of a restricted path is
 * audited, at most once per actor and route every few minutes; refusals are audited by
 * `requirePermission`.
 */
export const restrictLegacyRoutes: RequestHandler = (req, res, next) => {
  if (EXEMPT.some((re) => re.test(req.path))) {
    next();
    return;
  }
  legacyAccess(req, res, () => {
    const p = req.principal!;
    const route = `${req.method} ${maskedPath(req)}`;
    void currentAuditContext()?.sink?.recordThrottled(
      `legacy|${p.orgId}|${p.actor.type}:${p.actor.id}|${p.keyId ?? ''}|${route}`,
      { orgId: p.orgId, action: 'legacy.access', target: { type: 'route', id: route } },
    );
    next();
  });
};
