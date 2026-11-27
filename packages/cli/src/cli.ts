#!/usr/bin/env node
/**
 * xenon: command-line client for a Xenon Hub (docs/cli.md).
 *
 *   export XENON_HUB_URL=https://hub.example.com XENON_API_KEY=xk_...
 *   xenon devices list --available
 *   xenon sessions start --platform android --wait 5m --json
 */
import { run } from './index';

run(process.argv.slice(2), {
  env: process.env,
  io: {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  },
}).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  },
);
