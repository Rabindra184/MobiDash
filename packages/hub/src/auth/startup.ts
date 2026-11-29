import type { HubConfig } from '../config';

/**
 * Whether the Hub may start with this auth configuration. Without `XENON_API_KEY` in production it
 * refuses unless `hasAdminKey` reports a usable admin API key (unrevoked, unexpired, held by an
 * org admin or platform admin) or `hasAdminUser` reports an admin who could sign in (an active
 * user with a password who is an org admin or platform admin, or an active org admin who signs
 * in with Entra to an organisation with SSO on), since nothing else could authenticate. In dev
 * mode it starts open, with a warning, and treats every request as the default organisation's
 * admin.
 */
export async function checkAuthStartup(
  config: Pick<HubConfig, 'apiKey' | 'devMode'>,
  hasAdminKey?: () => Promise<boolean>,
  hasAdminUser?: () => Promise<boolean>,
): Promise<{ refuse?: string; warn?: string }> {
  if (config.apiKey) return {};
  if (!config.devMode) {
    const lookups: Array<[string, () => Promise<boolean>]> = [];
    if (hasAdminKey) lookups.push(['admin key', hasAdminKey]);
    if (hasAdminUser) lookups.push(['admin user', hasAdminUser]);
    if (lookups.length > 0) {
      for (const [what, lookup] of lookups) {
        try {
          if (await lookup()) return {};
        } catch (err) {
          return {
            refuse:
              `XENON_API_KEY is not set and the database could not be checked for an ${what}: ` +
              (err as Error).message,
          };
        }
      }
      return {
        refuse:
          'XENON_API_KEY is not set, NODE_ENV is production and no usable admin key or admin ' +
          'user (with a password, or an org admin signing in with Entra while SSO is on) ' +
          'exists: refusing to start a Hub that nobody could authenticate to. Set ' +
          'XENON_API_KEY, create an admin key with `xenon-hub admin create-key --role ' +
          'org_admin`, or create an admin user with `xenon-hub admin create-user --role ' +
          'org_admin`.',
      };
    }
    return {
      refuse:
        'XENON_API_KEY is not set and NODE_ENV is production: refusing to start a Hub that ' +
        'nobody could authenticate to. Set XENON_API_KEY.',
    };
  }
  return {
    warn:
      'XENON_API_KEY is not set and NODE_ENV is not production (dev mode): until an admin key ' +
      'or admin user exists, every request is treated as the default organisation admin. Set ' +
      'XENON_API_KEY or NODE_ENV=production before exposing this Hub.',
  };
}
