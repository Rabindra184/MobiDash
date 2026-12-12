/**
 * The purge of unkept manual sessions (the dashboard's take control) a grace period after they
 * end, against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { DeviceState } from '@xenon-device-management/core';
import { AuditService } from '../../src/audit/AuditService';
import type { AuditEventInput, AuditSink } from '../../src/audit/AuditService';
import { SYSTEM_ACTOR } from '../../src/audit/context';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import { ManualSessionSweeper } from '../../src/retention/ManualSessionSweeper';
import { RetentionSettingsService } from '../../src/retention/RetentionSettings';
import { parseArtifactRetention } from '../../src/retention/policy';
import { ManualSessions } from '../../src/session/manualSessions';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER_ORG = 'org_sweep_other';
const HOLD_ORG = 'org_sweep_hold';
const HOUR = 3_600_000;
const GRACE = 24 * HOUR;
const NOW = `(now() AT TIME ZONE 'utc')`;

/** Every table whose rows are filed under a session and go with it. */
const CHILD_TABLES = [
  'session_commands',
  'session_crashes',
  'session_metric_batches',
  'session_performance',
  'recording_marks',
  'recording_bookmarks',
  'healing_events',
] as const;

class RecordingSink implements AuditSink {
  events: AuditEventInput[] = [];
  async record(event: AuditEventInput): Promise<void> {
    this.events.push(event);
  }
}

const TESTER: Principal = {
  orgId: ORG,
  actor: { type: 'user', id: 'tester' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'cookie',
};

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Manual session sweeper (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let audit: RecordingSink;
    let sweeper: ManualSessionSweeper;
    const deviceIds: Record<string, string> = {};

    before(async () => {
      testDb = createTestDb('manual_sweeper');
      db = testDb.db;
      await db.organization.create({ data: { id: OTHER_ORG, name: 'Other', slug: 'sweep-other' } });
      await db.organization.create({ data: { id: HOLD_ORG, name: 'Hold', slug: 'sweep-hold' } });
      await db.retentionSettings.create({
        data: { organizationId: HOLD_ORG, legalHold: true, legalHoldReason: 'Case 7' },
      });
      for (const org of [ORG, OTHER_ORG, HOLD_ORG]) {
        const d = await db.device.create({
          data: {
            udid: `pixel-${org}`,
            host: 'mac-1',
            nodeId: 'node-1',
            platform: 'android',
            organizationId: org,
            lifecycleState: DeviceState.AVAILABLE,
            connectionState: 'CONNECTED',
          },
        });
        deviceIds[org] = d.id;
      }
    });

    after(async () => {
      await sweeper?.stop();
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      for (const t of [...CHILD_TABLES, 'artifacts', 'device_leases']) {
        await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
      }
      await db.session.deleteMany();
      await db.sessionRequest.deleteMany();
      audit = new RecordingSink();
      sweeper = new ManualSessionSweeper({ db, audit, graceMs: GRACE });
    });

    /**
     * A session row and its request. `endedAgo` (ms, on the database's clock) ends it, as
     * `SessionHistory` does; without it the session is still running.
     */
    async function seed(
      id: string,
      o: {
        origin?: 'test' | 'manual';
        org?: string;
        endedAgo?: number;
        kept?: boolean;
      } = {},
    ): Promise<void> {
      const org = o.org ?? ORG;
      await db.sessionRequest.create({
        data: {
          id,
          state: o.endedAgo === undefined ? 'ALLOCATED' : 'ENDED',
          capabilities: {},
          leaseTtlMs: 120_000,
          organizationId: org,
          createdByType: 'user',
          createdById: 'tester',
          deadlineAt: new Date(Date.now() + 60_000),
          manual: (o.origin ?? 'manual') === 'manual',
        },
      });
      const ended = o.endedAgo !== undefined;
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, name, status, desired_capabilities, session_capabilities,
              node_id, has_live_video, device_udid, device_platform, device_version,
              organization_id, origin, kept_at, kept_reason, "endTime", "updatedAt")
       VALUES ($1, 'Manual control', $2, '{}', '{}', 'node-1', false, 'pixel-9', 'android', '17',
               $3, $4, CASE WHEN $5 THEN ${NOW} END, CASE WHEN $5 THEN 'keep' END,
               CASE WHEN $6 THEN ${NOW} - $7::bigint * interval '1 millisecond' END, ${NOW})`,
        id,
        ended ? 'failed' : 'running',
        org,
        o.origin ?? 'manual',
        o.kept === true,
        ended,
        o.endedAgo ?? 0,
      );
    }

    /**
     * One row in every child table, filed under the session. `seq` and `performance` let a
     * second organisation's rows share a session id (commands and performance are unique by it).
     */
    async function children(
      id: string,
      org = ORG,
      o: { seq?: number; performance?: boolean } = {},
    ): Promise<void> {
      const base = { organizationId: org, sessionId: id };
      const at = new Date();
      await db.sessionCommand.create({
        data: {
          ...base,
          id: randomUUID(),
          seq: o.seq ?? 1,
          kind: 'webdriver',
          name: 'click',
          startedAt: at,
          durationMs: 5,
        },
      });
      await db.sessionCrash.create({
        data: { ...base, kind: 'crash', process: 'com.app', at, summary: 'boom', source: 'logcat' },
      });
      await db.sessionMetricBatch.create({
        data: { ...base, deviceId: deviceIds[org], firstAt: at, lastAt: at, samples: [] },
      });
      if (o.performance !== false) await db.sessionPerformance.create({ data: base });
      await db.recordingMark.create({
        data: {
          ...base,
          at,
          shape: 'rect',
          geometry: {},
          color: 'red',
          createdByType: 'user',
          createdById: 'tester',
        },
      });
      await db.recordingBookmark.create({
        data: {
          ...base,
          at,
          label: 'here',
          source: 'user',
          createdByType: 'user',
          createdById: 'tester',
        },
      });
      await db.healingEvent.create({
        data: {
          ...base,
          platform: 'android',
          deviceUdid: 'pixel-9',
          command: 'findElement',
          strategy: 'id',
          selector: 'login',
          healedStrategy: 'id',
          healedSelector: 'signin',
          confidence: 0.9,
          tier: 'Fuzzy XML',
          durationMs: 10,
        },
      });
    }

    async function artifact(
      sessionId: string,
      o: { org?: string; status?: string; expiresAt?: Date | null } = {},
    ): Promise<string> {
      const id = randomUUID();
      const org = o.org ?? ORG;
      await db.artifact.create({
        data: {
          id,
          organizationId: org,
          kind: 'screenshot',
          status: o.status ?? 'AVAILABLE',
          objectKey: `orgs/${org}/artifacts/${id}`,
          contentType: 'image/png',
          sizeBytes: BigInt(10),
          sha256: 'a'.repeat(64),
          sessionId,
          createdByType: 'node',
          createdById: 'node-1',
          expiresAt: o.expiresAt ?? null,
        },
      });
      return id;
    }

    async function childCounts(id: string, org?: string): Promise<Record<string, number>> {
      const out: Record<string, number> = {};
      for (const t of CHILD_TABLES) {
        const [r] = await db.$queryRawUnsafe(
          `SELECT count(*)::int AS n FROM "${t}"
            WHERE session_id = $1 AND ($2::text IS NULL OR organization_id = $2)`,
          id,
          org ?? null,
        );
        out[t] = r.n;
      }
      return out;
    }

    const all = (n: number) => Object.fromEntries(CHILD_TABLES.map((t) => [t, n]));

    async function exists(id: string): Promise<boolean> {
      return (await db.session.count({ where: { id } })) === 1;
    }

    it('purges an unkept manual session grace after it ended, with its commands, crashes, metric batches, performance, marks, bookmarks and heals', async () => {
      await seed('gone', { endedAgo: GRACE + HOUR });
      await children('gone');
      await seed('neighbour', { origin: 'test', endedAgo: GRACE + HOUR });
      await children('neighbour');

      expect(await sweeper.sweep()).to.deep.equal({ purged: 1 });

      expect(await exists('gone')).to.equal(false);
      expect(await childCounts('gone')).to.deep.equal(all(0));
      // Only what was filed under it.
      expect(await exists('neighbour')).to.equal(true);
      expect(await childCounts('neighbour')).to.deep.equal(all(1));
      expect(await sweeper.sweep()).to.deep.equal({ purged: 0 });
    });

    it('sets expires_at to now on its artifacts and leaves deleting them to the artifact sweeper', async () => {
      await seed('gone', { endedAgo: GRACE + HOUR });
      const shot = await artifact('gone');
      const failed = await artifact('gone', {
        status: 'FAILED',
        expiresAt: new Date(Date.now() + 7 * 24 * HOUR),
      });
      await seed('other', { origin: 'test', endedAgo: GRACE + HOUR });
      const othersShot = await artifact('other');

      const [{ before }] = await db.$queryRawUnsafe(`SELECT ${NOW} AS before`);
      await sweeper.sweep();
      const [{ after }] = await db.$queryRawUnsafe(`SELECT ${NOW} AS after`);

      for (const id of [shot, failed]) {
        const row = await db.artifact.findUnique({ where: { id } });
        expect(row, 'the row stays for the artifact sweeper').to.not.equal(null);
        expect(row.expiresAt.getTime()).to.be.within(before.getTime(), after.getTime());
      }
      expect((await db.artifact.findUnique({ where: { id: shot } })).status).to.equal('AVAILABLE');
      expect((await db.artifact.findUnique({ where: { id: othersShot } })).expiresAt).to.equal(
        null,
      );
    });

    it('keeps a session still inside the grace, a running one, a kept one, a test one, and every unkept one of an organisation on legal hold', async () => {
      await seed('inside', { endedAgo: GRACE - HOUR });
      await seed('running');
      await seed('kept', { endedAgo: GRACE + HOUR, kept: true });
      await seed('test', { origin: 'test', endedAgo: GRACE + HOUR });
      await seed('held', { org: HOLD_ORG, endedAgo: GRACE * 7 });
      for (const id of ['inside', 'running', 'kept', 'test']) await children(id);
      await children('held', HOLD_ORG);
      const heldShot = await artifact('held', { org: HOLD_ORG });
      // Proves the sweep ran and would purge an eligible row.
      await seed('control', { endedAgo: GRACE + HOUR });

      expect(await sweeper.sweep()).to.deep.equal({ purged: 1 });

      expect(await exists('control')).to.equal(false);
      for (const id of ['inside', 'running', 'kept', 'test', 'held']) {
        expect(await exists(id), id).to.equal(true);
        expect(await childCounts(id), id).to.deep.equal(all(1));
      }
      expect((await db.artifact.findUnique({ where: { id: heldShot } })).expiresAt).to.equal(null);

      // The hold lifted, its unkept sessions go at the next run.
      await db.retentionSettings.update({
        where: { organizationId: HOLD_ORG },
        data: { legalHold: false },
      });
      try {
        expect(await sweeper.sweep()).to.deep.equal({ purged: 1 });
        expect(await exists('held')).to.equal(false);
      } finally {
        await db.retentionSettings.update({
          where: { organizationId: HOLD_ORG },
          data: { legalHold: true },
        });
      }

      // Two hours on, the one that ended an hour inside the grace has passed it.
      const later = new ManualSessionSweeper({
        db,
        graceMs: GRACE,
        now: () => new Date(Date.now() + 2 * HOUR),
      });
      expect(await later.sweep()).to.deep.equal({ purged: 1 });
      expect(await exists('inside')).to.equal(false);
    });

    it('leaves its session_requests, device_leases, device_events and audit rows untouched', async () => {
      await seed('gone', { endedAgo: GRACE + HOUR });
      await db.deviceLease.create({
        data: {
          deviceId: deviceIds[ORG],
          ownerType: 'session',
          ownerId: 'gone',
          organizationId: ORG,
          state: 'RELEASED',
          expiresAt: new Date(),
          releasedAt: new Date(),
          releaseReason: 'session ended',
        },
      });
      await db.$executeRawUnsafe(
        `INSERT INTO audit_events (organization_id, actor_type, actor_id, action, target_type,
              target_id, outcome)
       VALUES ($1, 'user', 'tester', 'control.take', 'session', 'gone', 'success')`,
        ORG,
      );
      const snapshot = async () => ({
        requests: await db.$queryRawUnsafe(`SELECT * FROM session_requests ORDER BY id`),
        leases: await db.$queryRawUnsafe(`SELECT * FROM device_leases ORDER BY id`),
        events: await db.$queryRawUnsafe(`SELECT * FROM device_events ORDER BY id`),
        audit: await db.$queryRawUnsafe(`SELECT * FROM audit_events ORDER BY id`),
      });
      const before = await snapshot();
      expect(before.requests).to.have.length(1);
      expect(before.leases).to.have.length(1);
      expect(before.events).to.not.be.empty;
      expect(before.audit).to.have.length.at.least(1);

      expect(await sweeper.sweep()).to.deep.equal({ purged: 1 });

      expect(await exists('gone')).to.equal(false);
      expect(await snapshot()).to.deep.equal(before);
    });

    it('a keep that commits while the sweep waits on the row wins', async () => {
      await seed('raced', { endedAgo: GRACE + HOUR });
      await children('raced');
      await seed('control', { endedAgo: GRACE + HOUR });
      const manual = new ManualSessions(db, new RecordingSink(), GRACE);

      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      // The tester's keep holds the row (`FOR UPDATE`) in its own connection until released.
      const keeping = db.$transaction(
        async (tx: any) => {
          const kept = await manual.keep(TESTER, 'raced', 'keep', tx);
          locked();
          await released;
          return kept;
        },
        { timeout: 30_000 },
      );
      await isLocked;

      // The sweep runs while the keep is still open: it must not take the row.
      const during = await sweeper.sweep();
      release();
      expect(await keeping).to.equal('kept');
      expect(during).to.deep.equal({ purged: 1 });
      expect(await exists('control')).to.equal(false);

      expect(await sweeper.sweep()).to.deep.equal({ purged: 0 });
      expect(await exists('raced')).to.equal(true);
      expect(await childCounts('raced')).to.deep.equal(all(1));
    });

    it('two sweepers on one database purge each row once', async () => {
      // More than one batch, so the two claim around each other.
      const n = 230;
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, name, status, desired_capabilities, session_capabilities,
              node_id, has_live_video, device_udid, device_platform, device_version,
              organization_id, origin, "endTime", "updatedAt")
       SELECT 'bulk-' || g, 'Manual control', 'failed', '{}', '{}', 'node-1', false, 'pixel-9',
              'android', '17', $1, 'manual', ${NOW} - interval '2 days' - g * interval '1 second',
              ${NOW}
         FROM generate_series(1, $2::int) g`,
        ORG,
        n,
      );
      const auditA = new RecordingSink();
      const auditB = new RecordingSink();
      const a = new ManualSessionSweeper({ db, audit: auditA, graceMs: GRACE });
      const b = new ManualSessionSweeper({ db, audit: auditB, graceMs: GRACE });

      const [ra, rb] = await Promise.all([a.sweep(), b.sweep()]);

      expect(ra.purged + rb.purged).to.equal(n);
      expect(await db.session.count()).to.equal(0);
      const audited = [...auditA.events, ...auditB.events].reduce(
        (sum, e) => sum + Number((e.detail as any).sessions),
        0,
      );
      expect(audited).to.equal(n);
    });

    it('takes only rows filed under the purged session in its own organisation', async () => {
      await seed('gone', { endedAgo: GRACE + HOUR });
      await children('gone');
      await artifact('gone');
      // Another organisation's rows that carry the same session id are not the session's.
      await children('gone', OTHER_ORG, { seq: 2, performance: false });
      const theirs = await artifact('gone', { org: OTHER_ORG });

      expect(await sweeper.sweep()).to.deep.equal({ purged: 1 });

      expect(await childCounts('gone', ORG)).to.deep.equal(all(0));
      expect(await childCounts('gone', OTHER_ORG)).to.deep.equal({
        ...all(1),
        session_performance: 0,
      });
      expect((await db.artifact.findUnique({ where: { id: theirs } })).expiresAt).to.equal(null);
    });

    it('stop ends a run in flight after the batch it is in', async () => {
      await db.$executeRawUnsafe(
        `INSERT INTO "Session" (id, name, status, desired_capabilities, session_capabilities,
                node_id, has_live_video, device_udid, device_platform, device_version,
                organization_id, origin, "endTime", "updatedAt")
         SELECT 'bulk-' || g, 'Manual control', 'failed', '{}', '{}', 'node-1', false,
                'pixel-9', 'android', '17', $1, 'manual',
                ${NOW} - interval '2 days' - g * interval '1 second', ${NOW}
           FROM generate_series(1, 230) g`,
        ORG,
      );
      const run = sweeper.sweep();
      await sweeper.stop();
      expect(await run).to.deep.equal({ purged: 100 });
      expect(await db.session.count()).to.equal(130);
      // The rows it ran out of are not lost: the audit names what it did purge.
      expect(audit.events.map((e) => (e.detail as any).sessions)).to.deep.equal([100]);
    });

    it("an artifact-retention change does not revive a purged session's artifacts", async () => {
      await seed('gone', { endedAgo: GRACE + HOUR });
      const shot = await artifact('gone');
      await seed('test', { origin: 'test', endedAgo: GRACE + HOUR });
      const testShot = await artifact('test');
      await db.artifact.updateMany({ data: { completedAt: new Date('2026-12-01T00:00:00Z') } });
      await sweeper.sweep();
      const expired = (await db.artifact.findUnique({ where: { id: shot } })).expiresAt;

      const retention = new RetentionSettingsService({
        db,
        artifactDefaults: parseArtifactRetention({}),
        auditDays: 365,
      });
      await retention.update({ ...TESTER, role: 'org_admin' }, { artifacts: { screenshot: 30 } });

      expect((await db.artifact.findUnique({ where: { id: shot } })).expiresAt).to.deep.equal(
        expired,
      );
      expect(
        (await db.artifact.findUnique({ where: { id: testShot } })).expiresAt.toISOString(),
      ).to.equal('2026-12-31T00:00:00.000Z');
    });

    it("audits every other organisation's purge when one organisation's audit record fails", async () => {
      // The failing organisation's row ended first, so its record is attempted first.
      await seed('f1', { endedAgo: GRACE + 3 * HOUR });
      await seed('o1', { org: OTHER_ORG, endedAgo: GRACE + HOUR });
      const flaky: AuditSink = {
        record: async (event: AuditEventInput) => {
          if (event.orgId === ORG) throw new Error('audit store down');
          audit.events.push(event);
        },
      };
      const sweep = new ManualSessionSweeper({ db, audit: flaky, graceMs: GRACE });

      expect(await sweep.sweep()).to.deep.equal({ purged: 2 });

      expect(audit.events.map((e) => [e.orgId, e.action])).to.deep.equal([
        [OTHER_ORG, 'session.manual_purge'],
      ]);
      expect(audit.events[0].detail).to.include({ sessions: 1 });
    });

    it('writes one session.manual_purge audit per organisation per run with counts only', async () => {
      await seed('a1', { endedAgo: GRACE + HOUR });
      await children('a1');
      await artifact('a1');
      await seed('a2', { endedAgo: GRACE + 2 * HOUR });
      await seed('b1', { org: OTHER_ORG, endedAgo: GRACE + HOUR });
      await children('b1', OTHER_ORG);

      expect(await sweeper.sweep()).to.deep.equal({ purged: 3 });

      expect(audit.events).to.have.length(2);
      const byOrg = Object.fromEntries(audit.events.map((e) => [e.orgId, e]));
      expect(byOrg[ORG]).to.deep.include({
        action: 'session.manual_purge',
        actor: SYSTEM_ACTOR,
        target: { type: 'organization', id: ORG },
      });
      expect(byOrg[ORG].detail).to.deep.equal({
        sessions: 2,
        commands: 1,
        crashes: 1,
        metricBatches: 1,
        performance: 1,
        marks: 1,
        bookmarks: 1,
        heals: 1,
        artifactsExpired: 1,
      });
      expect(byOrg[OTHER_ORG].detail).to.deep.equal({
        sessions: 1,
        commands: 1,
        crashes: 1,
        metricBatches: 1,
        performance: 1,
        marks: 1,
        bookmarks: 1,
        heals: 1,
        artifactsExpired: 0,
      });

      // A run that purges nothing writes nothing.
      await sweeper.sweep();
      expect(audit.events).to.have.length(2);

      // Through the real audit trail, the record is stored as it was sent.
      await seed('c1', { endedAgo: GRACE + HOUR });
      const stored = new ManualSessionSweeper({ db, audit: new AuditService(db), graceMs: GRACE });
      expect(await stored.sweep()).to.deep.equal({ purged: 1 });
      const rows = await db.auditEvent.findMany({ where: { action: 'session.manual_purge' } });
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({
        organizationId: ORG,
        actorType: 'system',
        actorId: 'hub',
        targetType: 'organization',
        targetId: ORG,
        outcome: 'success',
      });
      expect(rows[0].detail).to.include({ sessions: 1, commands: 0, artifactsExpired: 0 });
    });
  },
);
