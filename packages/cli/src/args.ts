/**
 * Argument parsing for `xenon`. Small on purpose: every command declares the flags it takes, an
 * unknown flag is an error (a typo must not silently change what a CI job does), and nothing
 * here ever reads a secret from the command line.
 */

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** `string`: takes a value; `boolean`: present or not; `list`: may repeat. */
export type FlagKind = 'string' | 'boolean' | 'list';

export interface ParsedArgs {
  positionals: string[];
  strings: Record<string, string>;
  booleans: Record<string, boolean>;
  lists: Record<string, string[]>;
}

/** Flags every command takes. The API key is deliberately not one of them. */
export const GLOBAL_FLAGS: Record<string, FlagKind> = {
  hub: 'string',
  'api-key-file': 'string',
  json: 'boolean',
  help: 'boolean',
  version: 'boolean',
};

/** Flags that would put a secret where `ps` and shell history show it. */
const REFUSED = new Set(['api-key', 'key', 'apikey', 'token']);

export function parseArgs(argv: string[], flags: Record<string, FlagKind>): ParsedArgs {
  const known = { ...GLOBAL_FLAGS, ...flags };
  const out: ParsedArgs = { positionals: [], strings: {}, booleans: {}, lists: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      out.booleans.help = true;
      continue;
    }
    if (!arg.startsWith('--') || arg === '--') {
      if (arg.startsWith('-') && arg !== '-') throw new UsageError(`unknown option ${arg}`);
      out.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (REFUSED.has(name)) {
      // Never echo the argument: its value may be the key.
      throw new UsageError(
        `--${name} is not accepted: a key on the command line is visible to other users of the ` +
          'machine. Set XENON_API_KEY, or pass --api-key-file <path>',
      );
    }
    const kind = known[name];
    if (!kind) throw new UsageError(`unknown option --${name}`);
    if (kind === 'boolean') {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      out.booleans[name] = true;
      continue;
    }
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else if (i + 1 < argv.length) value = argv[++i];
    else throw new UsageError(`--${name} needs a value`);
    if (kind === 'list') (out.lists[name] ??= []).push(value);
    else if (name in out.strings) throw new UsageError(`--${name} given twice`);
    else out.strings[name] = value;
  }
  return out;
}

const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** `90s`, `10m`, `2h`, `1500ms` as milliseconds. A bare number is refused: its unit is a guess. */
export function parseDuration(text: string, flag: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text.trim());
  if (!m) throw new UsageError(`${flag} must be a length of time such as 90s, 10m or 2h`);
  const ms = Math.round(Number(m[1]) * UNITS[m[2]]);
  if (!(ms > 0)) throw new UsageError(`${flag} must be more than zero`);
  return ms;
}

export function parseInteger(text: string, flag: string, min = 0): number {
  const n = Number(text);
  if (!/^-?\d+$/.test(text.trim()) || !Number.isSafeInteger(n) || n < min) {
    throw new UsageError(`${flag} must be a whole number of at least ${min}`);
  }
  return n;
}

/**
 * `key=value` capabilities. A value that is JSON (true, 14, ["a"]) is taken as JSON, anything
 * else as text, so `--cap xenon:record=true` and `--cap appium:app=/path/app.apk` both work.
 */
export function parseCapability(entry: string): [string, unknown] {
  const eq = entry.indexOf('=');
  if (eq < 1) throw new UsageError(`--cap must be key=value`);
  const raw = entry.slice(eq + 1);
  try {
    return [entry.slice(0, eq), JSON.parse(raw)];
  } catch {
    return [entry.slice(0, eq), raw];
  }
}
