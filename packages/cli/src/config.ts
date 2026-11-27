import { readFileSync, statSync } from 'fs';
import { UsageError, type ParsedArgs } from './args';

export interface CliConfig {
  /** Origin of the Hub, without a path. */
  hub: string;
  apiKey: string;
  /** Set when the key would travel over plain HTTP to a machine that is not this one. */
  warning?: string;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The Hub's address and the key. The address comes from `--hub` or `XENON_HUB_URL`; the key from
 * `XENON_API_KEY` or a file named by `--api-key-file` (or `XENON_API_KEY_FILE`) that only its
 * owner can read. Neither is ever taken from the other: a URL with a user, password or query is
 * refused, since that is where keys end up in logs.
 */
export function resolveConfig(
  args: ParsedArgs,
  env: Record<string, string | undefined>,
  platform: string = process.platform,
): CliConfig {
  const rawHub = args.strings.hub ?? env.XENON_HUB_URL;
  if (!rawHub) throw new UsageError('no Hub address: pass --hub <url> or set XENON_HUB_URL');
  let url: URL;
  try {
    url = new URL(rawHub);
  } catch {
    throw new UsageError('the Hub address is not a URL (expected e.g. https://hub.example.com)');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError('the Hub address must start with http:// or https://');
  }
  if (url.username || url.password || url.search || url.hash) {
    // Not echoed: whatever is in there may be a credential.
    throw new UsageError(
      'the Hub address must not carry a user, password, query or fragment; ' +
        'the key is read from XENON_API_KEY or --api-key-file only',
    );
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new UsageError('the Hub address must not have a path (the CLI adds /xenon/api/v1)');
  }

  const keyFile = args.strings['api-key-file'] ?? env.XENON_API_KEY_FILE;
  let apiKey: string | undefined;
  if (keyFile) {
    apiKey = readKeyFile(keyFile, platform);
  } else {
    apiKey = env.XENON_API_KEY?.trim();
  }
  if (!apiKey) {
    throw new UsageError('no API key: set XENON_API_KEY or pass --api-key-file <path>');
  }
  if (/[\r\n]/.test(apiKey)) throw new UsageError('the API key must be a single line');

  const config: CliConfig = { hub: url.origin, apiKey };
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
    config.warning = `the API key is sent to ${url.host} over plain HTTP; use https://`;
  }
  return config;
}

function readKeyFile(path: string, platform: string): string {
  let mode: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new UsageError(`--api-key-file ${path} is not a file`);
    mode = stat.mode;
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read --api-key-file ${path}`);
  }
  // Windows has no such bits; everywhere else the file must be the owner's alone.
  if (platform !== 'win32' && (mode & 0o077) !== 0) {
    throw new UsageError(
      `--api-key-file ${path} can be read by other users of this machine; run: chmod 600 ${path}`,
    );
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new UsageError(`cannot read --api-key-file ${path}`);
  }
  const key = text.trim();
  if (!key) throw new UsageError(`--api-key-file ${path} is empty`);
  return key;
}
