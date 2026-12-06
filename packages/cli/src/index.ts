import { readFileSync } from 'fs';
import { join } from 'path';
import { GLOBAL_FLAGS, UsageError, parseArgs, type FlagKind } from './args';
import { ApiError, HubClient } from './client';
import { COMMANDS, EXIT, Interrupted, exitFor, type Command } from './commands';
import { resolveConfig } from './config';
import { clean, type Io } from './output';

export { EXIT, COMMANDS } from './commands';
export { OPERATIONS, ApiError, HubClient } from './client';
export { UsageError } from './args';
export type { Io } from './output';

export interface Runtime {
  env: Record<string, string | undefined>;
  io: Io;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Aborted (reason `SIGINT` or `SIGTERM`) when the process is asked to stop. */
  signal?: AbortSignal;
  platform?: string;
}

/** One level above `src/` and `dist/` alike. */
function version(): string {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

export function helpText(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  return [
    'xenon: command-line client for a Xenon Hub',
    '',
    'usage: xenon <command> [options]',
    '',
    'Commands:',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
    '',
    'Options for every command:',
    '  --hub <url>            the Hub, e.g. https://hub.example.com (or XENON_HUB_URL)',
    '  --api-key-file <path>  a file holding the API key, readable by you alone',
    '                         (or XENON_API_KEY_FILE; otherwise the key is XENON_API_KEY)',
    '  --json                 print the result as JSON',
    '  --help, --version',
    '',
    'The API key is never taken from the command line or from the Hub address.',
    'Exit codes: 0 done, 1 failed, 2 bad usage, 3 key refused or not allowed, 4 no device in time.',
    "Run 'xenon <command> --help' for a command's options.",
    '',
  ].join('\n');
}

function commandHelp(c: Command): string {
  return `usage: xenon ${c.name}${c.synopsis ? ` ${c.synopsis}` : ''}\n\n${c.summary}.\n`;
}

/** Every flag of every command, to find the command's words before its own flags are known. */
function allFlags(): Record<string, FlagKind> {
  const all: Record<string, FlagKind> = {};
  for (const c of COMMANDS) Object.assign(all, c.flags);
  return all;
}

function findCommand(positionals: string[]): { command: Command; words: number } | null {
  for (const words of [2, 1]) {
    const name = positionals.slice(0, words).join(' ');
    const command = COMMANDS.find((c) => c.name === name);
    if (command && positionals.length >= words) return { command, words };
  }
  return null;
}

/**
 * Runs one `xenon` invocation and returns its exit code. Results go to `io.out`, everything
 * else to `io.err`; nothing written to either ever contains the API key.
 */
export async function run(argv: string[], runtime: Runtime): Promise<number> {
  let io = runtime.io;
  try {
    const loose = parseArgs(argv, allFlags());
    if (loose.booleans.version) {
      io.out(`${version()}\n`);
      return EXIT.ok;
    }
    const found = findCommand(loose.positionals);
    if (!found) {
      if (loose.positionals.length === 0) {
        (loose.booleans.help ? io.out : io.err)(helpText());
        return loose.booleans.help ? EXIT.ok : EXIT.usage;
      }
      const group = COMMANDS.filter((c) => c.name.startsWith(`${loose.positionals[0]} `));
      if (group.length > 0 && loose.positionals.length === 1) {
        (loose.booleans.help ? io.out : io.err)(
          `usage: xenon ${loose.positionals[0]} <${group.map((c) => c.name.split(' ')[1]).join('|')}>\n`,
        );
        return loose.booleans.help ? EXIT.ok : EXIT.usage;
      }
      throw new UsageError(`unknown command ${loose.positionals.slice(0, 2).join(' ')}`);
    }
    const { command, words } = found;
    if (loose.booleans.help) {
      io.out(commandHelp(command));
      return EXIT.ok;
    }
    // Again with only this command's flags, so one that belongs to another command is refused.
    const args = parseArgs(argv, command.flags);
    args.positionals = args.positionals.slice(words);
    const config = resolveConfig(args, runtime.env, runtime.platform);
    io = redacting(runtime.io, config.apiKey);
    if (config.warning) io.err(`xenon: warning: ${config.warning}\n`);
    return await command.run({
      client: new HubClient(config.hub, config.apiKey, `xenon-cli/${version()}`),
      args,
      io,
      env: runtime.env,
      json: args.booleans.json === true,
      now: runtime.now ?? Date.now,
      sleep: runtime.sleep ?? ((ms) => sleepUnless(runtime.signal, ms)),
      signal: runtime.signal,
    });
  } catch (err) {
    if (err instanceof Interrupted) return err.exitCode;
    if (err instanceof UsageError) {
      io.err(`xenon: ${err.message}\nRun 'xenon --help' for usage.\n`);
      return EXIT.usage;
    }
    if (err instanceof ApiError) {
      // The message may quote the Hub: no control characters reach the terminal.
      io.err(`xenon: ${clean(err.message)}\n`);
      return exitFor(err);
    }
    io.err(`xenon: ${(err as Error)?.message ?? 'unexpected failure'}\n`);
    return EXIT.failed;
  }
}

/** A pause that ends early when `signal` aborts, so a stop is not held up by a poll's sleep. */
function sleepUnless(signal: AbortSignal | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

/** Shorter than this, a key is a word that turns up by chance (a dev Hub's `test`, `k`). */
const MIN_SCRUBBED_KEY = 12;

/**
 * Last line of defence: whatever is written, the key is not in it. A very short key is left
 * alone: replacing every `k` would wreck the output, JSON included, and hide nothing.
 */
function redacting(io: Io, secret: string): Io {
  if (secret.length < MIN_SCRUBBED_KEY) return io;
  const scrub = (text: string) => text.split(secret).join('[redacted]');
  return { out: (t) => io.out(scrub(t)), err: (t) => io.err(scrub(t)) };
}

export const GLOBAL_FLAG_NAMES = Object.keys(GLOBAL_FLAGS);
