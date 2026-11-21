import type { RequestHandler } from 'express';
import { requirePermission } from './middleware';

/**
 * Paths under /xenon/api (as seen by a handler mounted on that prefix, so without it) that are
 * already organisation-scoped and take their own role permissions. Everything else is a legacy,
 * instance-wide route and needs `legacy:access`, so a router added later is restricted by default.
 */
const EXEMPT: RegExp[] = [
  /^\/v1(\/|$)/,
  /^\/reservation(\/|$)/,
  // Device management (device-mgmt.router.ts); the legacy device list and detail stay restricted.
  /^\/devices\/[^/]+\/(block|unblock|quarantine|unquarantine|maintenance|tags)\/?$/,
];

const legacyAccess = requirePermission('legacy:access');

/** Mount right after `requireAuth` on `/xenon/api`. */
export const restrictLegacyRoutes: RequestHandler = (req, res, next) => {
  if (EXEMPT.some((re) => re.test(req.path))) {
    next();
    return;
  }
  legacyAccess(req, res, next);
};
