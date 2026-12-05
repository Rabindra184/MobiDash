// Names that mark a value as a secret, in `key: value`, `key=value` and JSON pairs. The secret word
// is found by a lookahead and the key then taken whole, so a long run of word characters is read
// in linear time.
const SECRET_KEY =
  '(?=[\\w-]*?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential))[\\w-]+';

/**
 * Applied in order to every log line, before the console and before OTLP export. Pattern-based:
 * it catches the shapes below (FailureDiagnosis's set, plus the lab's own token shapes, URL
 * userinfo and URL fragments), not every secret a line could hold.
 */
const REDACTIONS: Array<[RegExp, string | ((m: string) => string)]> = [
  // An Authorization header, with or without a scheme before its credential.
  [/(Authorization:\s*(?:(?:Bearer|Basic|Token)\s+)?)(\S+)/gi, '$1[REDACTED]'],
  [/(XENON_NODE_TOKEN\s*[=:]\s*)(\S+)/gi, '$1[REDACTED]'],
  [/(XENON_API_KEY['":\s]+)([^"',\s}]+)/gi, '$1[REDACTED]'],
  // JSON pairs whose key names a secret ("token", "password", "leaseToken", ...).
  [new RegExp(`("${SECRET_KEY}"\\s*:\\s*)"[^"]*"`, 'gi'), '$1"[REDACTED]"'],
  // JWTs and bearer or basic credentials anywhere in a line.
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]'],
  [/\b(bearer|basic)\s+(?!\[REDACTED\])[\w.~+/=-]{8,}/gi, '$1 [REDACTED]'],
  // key: value and key=value pairs whose key names a secret (x-xenon-access-key: ..., token=...).
  [
    new RegExp(
      `(?<![\\w-])(${SECRET_KEY})(\\s*[:=]\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^\\s,;&]+)`,
      'gi',
    ),
    '$1$2[REDACTED]',
  ],
  // The lab's own credentials: API keys, enrollment tokens, WebDriver and stream tokens.
  [/\b(?:xk|xne|xwd1|xwc1|xst1)[._][\w.-]{8,}/g, '[REDACTED]'],
  // URL userinfo (`//user:pass@host`) and URL fragments (`/xenon/#/watch/<token>` share links).
  // Each starts at most once per run of characters (a lookbehind, not \b), so a long line such as
  // `a-a-a-...` stays linear.
  [/((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, '$1[REDACTED]@'],
  // A `#` with a `/` before it in the same word: a URL's fragment, not `issue #12`.
  // The `#` is matched first so the lookbehind runs only at a `#`.
  [/#(?<=\/[^\s#"'<>]*#)[^\s"'<>]+/g, '#[REDACTED]'],
  // Personal data, as FailureDiagnosis redacts it.
  [/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/\+\d[\d\s-]{7,17}\d/g, '[phone]'],
  // Card numbers: 13 to 19 digits that pass the Luhn check.
  [/\b(?:\d[ -]?){12,18}\d\b/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[card]' : m)],
];

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function redactSecrets(input: string): string {
  let result = input;
  for (const [pattern, replacement] of REDACTIONS) {
    result = result.replace(pattern, replacement as any);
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

  // Guards synchronous re-entry only: a sink that logs through this logger while it runs. Exporter
  // failures never reach the sink: OpenTelemetry's diag and globalErrorHandler are not bridged to
  // this logger. A throwing sink must never break the caller's log line.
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
