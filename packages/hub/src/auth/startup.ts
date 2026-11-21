import type { HubConfig } from '../config';

/**
 * Whether the Hub may start with this auth configuration. Without `XENON_API_KEY` in production it
 * refuses unless `hasAdminKey` reports a usable admin API key (unrevoked, unexpired, held by an
 * org admin or platform admin), since nothing else could authenticate. In dev mode it starts
 * open, with a warning, and treats every request as the default organisation's admin.
 */
export async function checkAuthStartup(
  config: Pick<HubConfig, 'apiKey' | 'devMode'>,
  hasAdminKey?: () => Promise<boolean>,
): Promise<{ refuse?: string; warn?: string }> {
  if (config.apiKey) return {};
  if (!config.devMode) {
    if (hasAdminKey) {
      try {
        if (await hasAdminKey()) return {};
      } catch (err) {
        return {
          refuse:
            'XENON_API_KEY is not set and the database could not be checked for an admin key: ' +
            (err as Error).message,
        };
      }
      return {
        refuse:
          'XENON_API_KEY is not set, NODE_ENV is production and no usable admin key exists: ' +
          'refusing to start a Hub that nobody could authenticate to. Set XENON_API_KEY, or ' +
          'create an admin key with `xenon-hub admin create-key --role org_admin`.',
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
      'XENON_API_KEY is not set (dev mode): every request is treated as the default ' +
      'organisation admin. Set XENON_API_KEY or NODE_ENV=production before exposing this Hub.',
  };
}
