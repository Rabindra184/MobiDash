import * as fs from 'fs';
import * as path from 'path';

// From this file, not the working directory, so the suite finds it wherever mocha runs from.
const MIGRATION = path.resolve(
  __dirname,
  '../../../core/prisma/migrations/20261205130000_manual_sessions/migration.sql',
);

/**
 * The manual-session backfill exactly as the migration runs it, read from the migration file
 * between its marker comments. A test schema is migrated while empty, so the backfill only means
 * something when a test seeds rows first and runs it again.
 */
export const BACKFILL_SQL: string = (() => {
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  const match = /-- backfill:start\n([\s\S]*?)-- backfill:end/.exec(sql);
  if (!match) throw new Error(`no backfill markers in ${MIGRATION}`);
  return match[1].trim().replace(/;$/, '');
})();
