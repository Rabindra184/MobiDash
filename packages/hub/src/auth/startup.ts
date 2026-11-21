import type { HubConfig } from '../config';

/**
 * Whether the Hub may start with this auth configuration. In production it refuses without
 * `XENON_API_KEY`, since nothing else could authenticate; in dev mode it starts open, with a
 * warning, and treats every request as the default organisation's admin.
 */
export function checkAuthStartup(config: Pick<HubConfig, 'apiKey' | 'devMode'>): {
  refuse?: string;
  warn?: string;
} {
  if (config.apiKey) return {};
  if (!config.devMode) {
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
