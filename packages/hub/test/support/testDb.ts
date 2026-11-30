import { execFileSync } from 'child_process';
import * as path from 'path';
import { disconnectDb, getDbClient } from '@xenon/core';

/** Set to a Postgres URL to run the real-database suites; they are skipped otherwise. */
export const TEST_DATABASE_URL = process.env.XENON_TEST_DATABASE_URL;

export interface TestDb {
  db: any;
  drop(): Promise<void>;
}

const DROP_ATTEMPTS = 5;

/** Postgres `deadlock_detected` (40P01), as Prisma reports a failed raw query. */
function isDeadlock(err: unknown): boolean {
  const e = err as { meta?: { code?: string }; message?: string };
  return e?.meta?.code === '40P01' || /\b40P01\b/.test(e?.message ?? '');
}

/** Migrate a throwaway schema and return a Prisma client bound to it. Call from `before`. */
export function createTestDb(label: string): TestDb {
  const schema = `${label}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const url = new URL(TEST_DATABASE_URL!);
  url.searchParams.set('schema', schema);
  process.env.DATABASE_URL = url.toString();
  execFileSync(
    'pnpm',
    ['exec', 'prisma', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'],
    { cwd: path.resolve(process.cwd(), '../core'), env: process.env, stdio: 'pipe' },
  );
  const db = getDbClient();
  return {
    db,
    async drop() {
      // A Hub's background work (the live-events poll, a sweep) can still be mid-query when a
      // test ends; DROP's exclusive locks then deadlock against its share locks and Postgres
      // kills one side. The drop is only cleanup, so it is retried.
      for (let attempt = 1; ; attempt++) {
        try {
          await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          break;
        } catch (err) {
          if (attempt >= DROP_ATTEMPTS || !isDeadlock(err)) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
        }
      }
      await disconnectDb();
    },
  };
}
