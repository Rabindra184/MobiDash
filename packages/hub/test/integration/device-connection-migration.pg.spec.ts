/**
 * The XEN-101 migration on a lab that was running: devices in DISCONNECTED and RECOVERING (states
 * that leave the operational machine) take the lifecycle their leases and pending cleanup imply,
 * and every device gets a connection state from what was known before the upgrade.
 *
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { disconnectDb, getDbClient } from '@xenon-device-management/core';
import { TEST_DATABASE_URL } from '../support/testDb';

const PREVIOUS = '20261122200000_audit_events';
const coreDir = path.resolve(process.cwd(), '../core');
const prismaDir = path.join(coreDir, 'prisma');

function migrateDeploy(schemaFile: string): void {
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy', '--schema', schemaFile], {
    cwd: coreDir,
    env: process.env,
    stdio: 'pipe',
  });
}

/** The schema and migrations, those after `upTo` left out when it is given. */
function copyMigrations(dir: string, upTo?: string): string {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  fs.copyFileSync(path.join(prismaDir, 'schema.prisma'), path.join(dir, 'schema.prisma'));
  for (const entry of fs.readdirSync(path.join(prismaDir, 'migrations'))) {
    if (upTo && entry !== 'migration_lock.toml' && entry.localeCompare(upTo) > 0) continue;
    fs.cpSync(path.join(prismaDir, 'migrations', entry), path.join(dir, 'migrations', entry), {
      recursive: true,
    });
  }
  return path.join(dir, 'schema.prisma');
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Migration to separate connection and lifecycle state (real Postgres)',
  function () {
    this.timeout(120_000);
    let schema: string;
    let tmpDir: string;
    let db: any;

    const device = async (id: string) =>
      (
        await db.$queryRawUnsafe(
          `SELECT lifecycle_state AS state, connection_state AS connection,
                  connection_changed_at AS "changedAt"
             FROM "Device" WHERE id = $1`,
          id,
        )
      )[0];

    before(async () => {
      schema = `device_connection_migration_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const url = new URL(TEST_DATABASE_URL!);
      url.searchParams.set('schema', schema);
      process.env.DATABASE_URL = url.toString();
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-connection-migration-'));
      migrateDeploy(copyMigrations(path.join(tmpDir, 'before'), PREVIOUS));
      db = getDbClient();

      const sql = (text: string) => db.$executeRawUnsafe(text);
      await sql(`INSERT INTO nodes (id, name, status, updated_at) VALUES
                   ('node-up', 'mac-up', 'ONLINE', now()),
                   ('node-down', 'mac-down', 'OFFLINE', now())`);
      // [id, node, lifecycle, reported_ready, cleanup_id]
      const rows: [string, string, string, boolean, string | null][] = [
        ['leased-away', 'node-up', 'DISCONNECTED', false, null],
        ['overdue-away', 'node-up', 'DISCONNECTED', false, null],
        ['dirty-away', 'node-up', 'DISCONNECTED', false, 'round-1'],
        ['reserved-away', 'node-up', 'DISCONNECTED', false, null],
        ['free-away', 'node-up', 'DISCONNECTED', false, null],
        ['recovering', 'node-up', 'RECOVERING', true, null],
        ['recovering-dirty', 'node-up', 'RECOVERING', true, 'round-2'],
        ['available', 'node-up', 'AVAILABLE', true, null],
        ['available-node-down', 'node-down', 'AVAILABLE', true, null],
        ['maintenance', 'node-up', 'MAINTENANCE', false, null],
      ];
      for (const [id, nodeId, state, ready, cleanupId] of rows) {
        await db.$executeRawUnsafe(
          `INSERT INTO "Device" (udid, host, id, node_id, platform, lifecycle_state, reported_ready,
                                 cleanup_id, "updatedAt")
           VALUES ($1, 'mac', $1, $2, 'android', $3, $4, $5, now())`,
          id,
          nodeId,
          state,
          ready,
          cleanupId,
        );
      }
      await sql(`INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                                            organization_id, expires_at) VALUES
        ('l-leased', 'leased-away', 'OWNERSHIP', 'ACTIVE', 'session', 's1', 'org_default',
         now() + interval '1 hour'),
        ('l-overdue', 'overdue-away', 'OWNERSHIP', 'ACTIVE', 'session', 's2', 'org_default',
         now() - interval '1 hour'),
        ('l-reserved', 'reserved-away', 'RESERVATION', 'ACTIVE', 'reservation', 'alice',
         'org_default', now() + interval '1 hour'),
        ('l-old', 'free-away', 'OWNERSHIP', 'RELEASED', 'session', 's0', 'org_default', now())`);

      migrateDeploy(copyMigrations(path.join(tmpDir, 'after')));
    });

    after(async () => {
      if (db) await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await disconnectDb();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('gives each unreachable device the lifecycle its leases and cleanup imply', async () => {
      expect(await device('leased-away')).to.include({
        state: 'LEASED',
        connection: 'DISCONNECTED',
      });
      // Overdue but not swept: still leased, so the sweeper releases it and the cleanup starts.
      expect(await device('overdue-away')).to.include({ state: 'LEASED' });
      expect(await device('dirty-away')).to.include({
        state: 'CLEANUP',
        connection: 'DISCONNECTED',
      });
      expect(await device('reserved-away')).to.include({ state: 'RESERVED' });
      expect(await device('free-away')).to.include({ state: 'AVAILABLE' });
      expect(await device('recovering')).to.include({
        state: 'AVAILABLE',
        connection: 'CONNECTED',
      });
      expect(await device('recovering-dirty')).to.include({ state: 'CLEANUP' });
    });

    it('marks only reported-ready devices on an online Node connected', async () => {
      const connected = await device('available');
      expect(connected).to.include({ state: 'AVAILABLE', connection: 'CONNECTED' });
      expect(connected.changedAt).to.be.an.instanceOf(Date);
      expect(await device('available-node-down')).to.include({ connection: 'DISCONNECTED' });
      expect(await device('maintenance')).to.include({
        state: 'MAINTENANCE',
        connection: 'DISCONNECTED',
      });
    });

    it('leaves no device in a state the state machine no longer has', async () => {
      const left = await db.$queryRawUnsafe(
        `SELECT id FROM "Device" WHERE lifecycle_state IN ('DISCONNECTED', 'RECOVERING')`,
      );
      expect(left).to.deep.equal([]);
    });

    it('records no history for the backfill, and records changes made afterwards', async () => {
      expect(
        Number((await db.$queryRawUnsafe(`SELECT count(*) AS n FROM device_events`))[0].n),
      ).to.equal(0);
      await db.$executeRawUnsafe(
        `UPDATE "Device" SET connection_state = 'CONNECTED' WHERE id = 'free-away'`,
      );
      const rows = await db.$queryRawUnsafe(
        `SELECT kind, from_state AS "from", to_state AS "to", cause FROM device_events`,
      );
      expect(rows).to.deep.equal([
        { kind: 'connection', from: 'DISCONNECTED', to: 'CONNECTED', cause: null },
      ]);
    });
  },
);
