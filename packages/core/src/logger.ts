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
    result = result.replace(pattern, (match, secret) => match.replace(secret, '[REDACTED]'));
  }
  return result;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Receives every line after redaction, without the console prefix. Only `initTelemetry` installs
 * one (OTLP log export, docs/adr/0040), so a process that never starts telemetry, such as the
 * `admin` CLI, sends its logs nowhere but the console.
 */
export type LogSink = (level: LogLevel, scope: string, text: string) => void;

let sink: LogSink | null = null;
let inSink = false;

export function setLogSink(next: LogSink | null): void {
  sink = next;
}

export interface ScopedLogger {
  debug: (msg: string, ...args: unknown[]) => void;
  info: (msg: string, ...args: unknown[]) => void;
  warn: (msg: string, ...args: unknown[]) => void;
  error: (msg: string, ...args: unknown[]) => void;
}

function write(level: LogLevel, scope: string, msg: string, args: unknown[]): void {
  const redacted = redactSecrets(msg);
  const prefix = `[${new Date().toISOString()}] [${level.toUpperCase()}] [${scope}]`;
  const extra = args.length > 0 ? ' ' + args.map(String).map(redactSecrets).join(' ') : '';

  console[level === 'debug' ? 'log' : level](`${prefix} ${redacted}${extra}`);

  // A sink that logs while it runs (an exporter's own failure) must not loop back into itself,
  // and a failing sink must never break the caller's log line.
  if (sink && !inSink) {
    inSink = true;
    try {
      sink(level, scope, `${redacted}${extra}`);
    } catch {
      // Export is best effort; the console already has the line.
    } finally {
      inSink = false;
    }
  }
}

export function createLogger(scope: string): ScopedLogger {
  return {
    debug: (msg, ...args) => write('debug', scope, msg, args),
    info: (msg, ...args) => write('info', scope, msg, args),
    warn: (msg, ...args) => write('warn', scope, msg, args),
    error: (msg, ...args) => write('error', scope, msg, args),
  };
}
