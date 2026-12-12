/**
 * The identity-and-tenancy migration on a database that already holds rows: migrate a schema to
 * the previous migration, insert one row per tenant-scoped table, then apply the rest. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { disconnectDb, getDbClient } from '@xenon-device-management/core';
import { TEST_DATABASE_URL } from '../support/testDb';

const PREVIOUS = '20261121030000_device_admin_state';
const coreDir = path.resolve(process.cwd(), '../core');
const prismaDir = path.join(coreDir, 'prisma');

function migrateDeploy(schemaFile: string): void {
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy', '--schema', schemaFile], {
    cwd: coreDir,
    env: process.env,
    stdio: 'pipe',
  });
}

/** A copy of the schema and of every migration up to and including `PREVIOUS`. */
function copyUpToPrevious(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-identity-migration-'));
  fs.copyFileSync(path.join(prismaDir, 'schema.prisma'), path.join(dir, 'schema.prisma'));
  const target = path.join(dir, 'migrations');
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(path.join(prismaDir, 'migrations'))) {
    if (entry.localeCompare(PREVIOUS) > 0 && entry !== 'migration_lock.toml') continue;
    fs.cpSync(path.join(prismaDir, 'migrations', entry), path.join(target, entry), {
      recursive: true,
    });
  }
  return dir;
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Identity and tenancy migration (real Postgres)',
  function () {
    this.timeout(180_000);

    let schema: string;
    let tmpDir: string;
    let db: any;

    const orgOf = async (table: string, id: string): Promise<string | null> => {
      const rows = await db.$queryRawUnsafe(
        `SELECT organization_id FROM "${table}" WHERE id = $1`,
        id,
      );
      return rows[0].organization_id;
    };

    before(async () => {
      schema = `identity_mig_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const url = new URL(TEST_DATABASE_URL!);
      url.searchParams.set('schema', schema);
      process.env.DATABASE_URL = url.toString();

      tmpDir = copyUpToPrevious();
      migrateDeploy(path.join(tmpDir, 'schema.prisma'));

      db = getDbClient();
      await db.$executeRawUnsafe(
        `INSERT INTO "Device" (udid, host, id, "updatedAt") VALUES ('u-1', 'mac-1', 'dev-1', now())`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO nodes (id, name, updated_at) VALUES ('node-1', 'mac-1', now())`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO device_leases (id, device_id, owner_type, owner_id, expires_at)
         VALUES ('lease-1', 'dev-1', 'session', 'sr-1', now() + interval '1 hour')`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO session_requests (id, capabilities, lease_ttl_ms, deadline_at)
         VALUES ('sr-1', '{}'::jsonb, 60000, now() + interval '1 hour')`,
      );
      await db.$executeRawUnsafe(`INSERT INTO "Build" (id, "updatedAt") VALUES ('build-1', now())`);
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, desired_capabilities, session_capabilities, node_id,
           has_live_video, device_udid, device_platform, device_version, "updatedAt")
         VALUES ('sess-1', '{}', '{}', 'node-1', false, 'u-1', 'android', '14', now())`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO "App" (id, name, filename, filepath, mimetype, size, "updatedAt")
         VALUES ('app-1', 'a', 'a.apk', '/tmp/a.apk', 'application/octet-stream', 1, now())`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO "WebhookConfig" (id, url, events, "updatedAt")
         VALUES ('hook-1', 'http://example.test', '[]', now())`,
      );

      migrateDeploy('prisma/schema.prisma');
    });

    after(async () => {
      if (db) await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await disconnectDb();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('creates the default organisation', async () => {
      const rows = await db.$queryRawUnsafe(`SELECT id, name, slug FROM organizations`);
      expect(rows).to.deep.equal([{ id: 'org_default', name: 'Default', slug: 'default' }]);
    });

    it('moves every existing row into the default organisation', async () => {
      const existing: Array<[string, string]> = [
        ['Device', 'dev-1'],
        ['nodes', 'node-1'],
        ['device_leases', 'lease-1'],
        ['session_requests', 'sr-1'],
        ['Build', 'build-1'],
        ['Session', 'sess-1'],
      ];
      for (const [table, id] of existing) {
        expect(await orgOf(table, id), table).to.equal('org_default');
      }
    });

    it('drops the legacy App and WebhookConfig tables, rows and all', async () => {
      const rows = await db.$queryRawUnsafe(
        `SELECT to_regclass('"App"')::text AS app, to_regclass('"WebhookConfig"')::text AS hook`,
      );
      expect(rows).to.deep.equal([{ app: null, hook: null }]);
    });

    it('refuses a device lease without an organisation', async () => {
      let error: any;
      try {
        await db.$executeRawUnsafe(
          `INSERT INTO device_leases (id, device_id, owner_type, owner_id, expires_at)
           VALUES ('lease-2', 'dev-1', 'session', 'sr-2', now() + interval '1 hour')`,
        );
      } catch (e) {
        error = e;
      }
      expect(error, 'insert without organization_id').to.exist;
      expect(String(error.message), 'not-null violation').to.match(/23502/);
    });

    it('refuses a session request without an organisation', async () => {
      let error: any;
      try {
        await db.$executeRawUnsafe(
          `INSERT INTO session_requests (id, capabilities, lease_ttl_ms, deadline_at)
           VALUES ('sr-2', '{}'::jsonb, 60000, now() + interval '1 hour')`,
        );
      } catch (e) {
        error = e;
      }
      expect(error, 'insert without organization_id').to.exist;
      expect(String(error.message), 'not-null violation').to.match(/23502/);
    });

    it('puts a legacy Session row written without an organisation into the default one', async () => {
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, desired_capabilities, session_capabilities, node_id,
           has_live_video, device_udid, device_platform, device_version, "updatedAt")
         VALUES ('sess-2', '{}', '{}', 'node-1', false, 'u-1', 'android', '14', now())`,
      );
      expect(await orgOf('Session', 'sess-2')).to.equal('org_default');
    });

    it('refuses an organisation id that does not exist', async () => {
      let error: any;
      try {
        await db.$executeRawUnsafe(
          `INSERT INTO "Build" (id, "updatedAt", organization_id) VALUES ('build-2', now(), 'nope')`,
        );
      } catch (e) {
        error = e;
      }
      expect(error, 'insert with unknown organization_id').to.exist;
      expect(String(error.message)).to.match(/Build_organization_id_fkey/);
    });

    it('records who created a session request', async () => {
      const cols = await db.$queryRawUnsafe(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'session_requests'
           AND column_name IN ('created_by_type', 'created_by_id') ORDER BY column_name`,
        schema,
      );
      expect(cols).to.deep.equal([
        { column_name: 'created_by_id', is_nullable: 'YES' },
        { column_name: 'created_by_type', is_nullable: 'YES' },
      ]);
    });

    it('creates the identity tables', async () => {
      const rows = await db.$queryRawUnsafe(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = $1
           AND table_name IN ('users', 'memberships', 'service_accounts', 'api_keys',
                              'user_sessions', 'user_tokens')
         ORDER BY table_name`,
        schema,
      );
      expect(rows.map((r: any) => r.table_name)).to.deep.equal([
        'api_keys',
        'memberships',
        'service_accounts',
        'user_sessions',
        'user_tokens',
        'users',
      ]);
    });
  },
);
