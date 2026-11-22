import { execFileSync } from 'child_process';
import * as path from 'path';
import { disconnectDb, getDbClient } from '@xenon/core';

/** Set to a Postgres URL to run the real-database suites; they are skipped otherwise. */
export const TEST_DATABASE_URL = process.env.XENON_TEST_DATABASE_URL;

export interface TestDb {
  db: any;
  drop(): Promise<void>;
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
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await disconnectDb();
    },
  };
}
