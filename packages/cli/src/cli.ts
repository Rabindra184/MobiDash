#!/usr/bin/env node
/**
 * xenon: command-line client for a Xenon Hub (docs/cli.md).
 *
 *   export XENON_HUB_URL=https://hub.example.com XENON_API_KEY=xk_...
 *   xenon devices list --available
 *   xenon sessions start --platform android --wait 5m --json
 */
import { signalAware } from './commands';
import { run } from './index';

const exitFor = (name: 'SIGINT' | 'SIGTERM') => (name === 'SIGTERM' ? 143 : 130);
/** Once stdout has drained: piped `--json` output is written asynchronously on macOS. */
const exitAfterOutput = (code: number) => process.stdout.write('', () => process.exit(code));

// A wait stopped by Ctrl-C or SIGTERM cancels its queued request before it exits; any other
// command stops at once. `once`: a second signal falls back to the default and ends it now.
const stop = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'] as const) {
  process.once(name, () => {
    stop.abort(name);
    if (signalAware.waits === 0) process.exit(exitFor(name));
  });
}

run(process.argv.slice(2), {
  env: process.env,
  signal: stop.signal,
  io: {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  },
}).then(
  (code) => {
    process.exitCode = code;
    // A call the Hub was still holding open would keep the process alive after Ctrl-C.
    if (stop.signal.aborted) exitAfterOutput(code);
  },
  () => {
    process.exitCode = 1;
  },
);
