const SECRET_PATTERNS: RegExp[] = [
  /Authorization:\s*\S+\s+(\S+)/gi,
  /XENON_NODE_TOKEN\s*[=:]\s*(\S+)/gi,
  /XENON_API_KEY['":\s]+([^"',\s}]+)/gi,
  /"token"\s*:\s*"([^"]+)"/gi,
  /"password"\s*:\s*"([^"]+)"/gi,
];

export function redactSecrets(input: string): string {
  let result = input;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (match, secret) =>
      match.replace(secret, '[REDACTED]')
    );
  }
  return result;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ScopedLogger {
  debug: (msg: string, ...args: unknown[]) => void;
  info:  (msg: string, ...args: unknown[]) => void;
  warn:  (msg: string, ...args: unknown[]) => void;
  error: (msg: string, ...args: unknown[]) => void;
}

function write(level: LogLevel, scope: string, msg: string, args: unknown[]): void {
  const redacted = redactSecrets(msg);
  const prefix   = `[${new Date().toISOString()}] [${level.toUpperCase()}] [${scope}]`;
  const extra    = args.length > 0 ? ' ' + args.map(String).map(redactSecrets).join(' ') : '';
  // eslint-disable-next-line no-console
  console[level === 'debug' ? 'log' : level](`${prefix} ${redacted}${extra}`);
}

export function createLogger(scope: string): ScopedLogger {
  return {
    debug: (msg, ...args) => write('debug', scope, msg, args),
    info:  (msg, ...args) => write('info',  scope, msg, args),
    warn:  (msg, ...args) => write('warn',  scope, msg, args),
    error: (msg, ...args) => write('error', scope, msg, args),
  };
}
