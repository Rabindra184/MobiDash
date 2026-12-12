/**
 * `pnpm --filter @xenon-device-management/hub load -- --minutes 5 --churn 30` (docs/load-testing.md). Exits 1 when
 * the run found a problem, 2 for bad arguments.
 */
import path from 'path';
import { parseArgs } from 'util';
import { TEST_DATABASE_URL } from '../support/testDb';
import { problems } from './report';
import { runLoad } from './runLoad';

const FLAGS = ['seconds', 'minutes', 'nodes', 'devices', 'clients', 'churn'] as const;

function usage(message: string): never {
  console.error(`${message}\nusage: load -- ${FLAGS.map((f) => `[--${f} <n>]`).join(' ')}`);
  process.exit(2);
}

async function main(): Promise<void> {
  let values: Record<string, string | boolean | undefined> = {};
  try {
    ({ values } = parseArgs({
      // pnpm passes the `--` that separates its own flags on to the script.
      args: process.argv.slice(2).filter((a) => a !== '--'),
      options: Object.fromEntries(FLAGS.map((f) => [f, { type: 'string' as const }])),
    }));
  } catch (err) {
    usage((err as Error).message);
  }
  const number = (flag: (typeof FLAGS)[number], fallback: number, least = 1): number => {
    const value = values[flag] === undefined ? fallback : Number(values[flag]);
    if (!Number.isInteger(value) || value < least) {
      usage(`--${flag} must be a whole number of at least ${least}`);
    }
    return value;
  };
  if (!TEST_DATABASE_URL) usage('set XENON_TEST_DATABASE_URL to a throwaway Postgres');
  if (values.seconds !== undefined && values.minutes !== undefined) {
    usage('give --seconds or --minutes, not both');
  }
  // A signal would end this process without running anything, leaving the Hub behind.
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));

  const options = {
    seconds: values.minutes === undefined ? number('seconds', 60) : number('minutes', 1) * 60,
    nodes: number('nodes', 5),
    devicesPerNode: number('devices', 4),
    clients: number('clients', 40),
    churnSeconds: number('churn', 0, 0),
  };
  const report = await runLoad({
    ...options,
    hubCommand: [process.execPath, path.resolve(__dirname, '../../dist/index.js')],
    log: (line) => console.error(line),
  });

  console.log(JSON.stringify({ options, report }, null, 2));
  const found = problems(report);
  console.error(found.length ? `FAILED:\n  ${found.join('\n  ')}` : 'No problem found.');
  process.exit(found.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
