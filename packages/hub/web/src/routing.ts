/**
 * The dashboard's pages in the address bar: `#/devices`, `#/sessions`, ... so a page can be linked,
 * bookmarked and reloaded, and the browser's back and forward move between pages. The hash is the
 * page; `xenon.route` in localStorage only remembers the last one for a bare `/xenon/`.
 *
 * Other hash routes are not pages and are left alone: `#/wall`, `#/watch/<token>`,
 * `#/oauth/consent/<id>`, `#/invite/<token>`, `#/reset/<token>`, `#/sso-denied` and `#/sso-test`.
 * Nothing secret ever goes in a page's hash.
 */

export const ROUTE_KEYS = [
  'overview',
  'lab',
  'sessions',
  'builds',
  'healing',
  'devices',
  'remote',
  'live',
  'nodes',
  'reservations',
  'apps',
  'webhooks',
  'ai',
  'sso',
  'retention',
  'account',
  'organization',
  'audit',
] as const;

export type RouteKey = (typeof ROUTE_KEYS)[number];

const KEYS: ReadonlySet<string> = new Set(ROUTE_KEYS);

// Pages that were folded into others: Runs into Sessions (its recordings are a filter there),
// Settings into Account.
const RENAMED: Readonly<Record<string, RouteKey>> = {
  recordings: 'sessions',
  settings: 'account',
};

/** A stored or linked page name as a page, or null when it names none. */
export function routeKey(name: string | null | undefined): RouteKey | null {
  if (!name) return null;
  const key = Object.prototype.hasOwnProperty.call(RENAMED, name) ? RENAMED[name] : name;
  return KEYS.has(key) ? (key as RouteKey) : null;
}

/**
 * The page a hash names (`#/devices`, `#/devices/`, `#/devices?org=acme`), or null for anything
 * that is not a page: an empty hash, the other hash routes, or a name no page has.
 */
export function parseAppRoute(hash: string | null | undefined): RouteKey | null {
  const m = /^#\/([a-z]+)\/?(?:\?.*)?$/.exec(hash ?? '');
  return m ? routeKey(m[1]) : null;
}

/** The hash for a page. */
export function routeHash(route: RouteKey): string {
  return `#/${route}`;
}

/** The page to open on: the address bar's first, then the last one this browser showed. */
export function initialRoute(hash: string | null | undefined, saved: string | null): RouteKey {
  return parseAppRoute(hash) ?? routeKey(saved) ?? 'overview';
}

// The hash routes other readers own (`auth.ts`, `ssoModel.ts`, the wall view in `App.tsx`).
const NOT_A_PAGE = /^#\/(?:wall|watch|oauth|invite|reset|sso-denied|sso-test)(?:[/?]|$)/;

/**
 * Whether the dashboard may write its page into the address bar: over anything but a hash route
 * another reader owns (the wall view keeps its own). A hash that names nothing is replaced.
 */
export function mayWriteRoute(hash: string | null | undefined): boolean {
  return !NOT_A_PAGE.test(hash ?? '');
}
