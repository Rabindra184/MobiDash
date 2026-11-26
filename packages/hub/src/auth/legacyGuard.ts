import type { RequestHandler } from 'express';
import { maskedPath, requirePermission } from './middleware';
import { currentAuditContext } from '../audit/context';

/**
 * Paths under /xenon/api (as seen by a handler mounted on that prefix, so without it) that are
 * already organisation-scoped and take their own role permissions. Everything else is a legacy,
 * instance-wide route and needs `legacy:access`, so a router added later is restricted by default.
 */
const EXEMPT: RegExp[] = [
  /^\/v1(\/|$)/,
  /^\/reservation(\/|$)/,
  // The plugin's SDK lease routes (ADR-0030): the same organisation-scoped router as /v1/sdk.
  /^\/sdk\/(leases|version)(\/|$)/,
  // The plugin's self-healing routes (ADR-0031): the same organisation-scoped router as /v1/healing.
  /^\/healing(\/|$)/,
  // Device management (device-mgmt.router.ts); the legacy device list and detail stay restricted.
  /^\/devices\/[^/]+\/(block|unblock|quarantine|unquarantine|tags)\/?$/,
];

const legacyAccess = requirePermission('legacy:access');

/**
 * Mount right after `requireAuth` on `/xenon/api`. Use of a legacy route is audited, at most once
 * per actor and route every few minutes (the dashboard polls them); refusals are audited by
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
