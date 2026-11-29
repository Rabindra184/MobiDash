/**
 * Startup recovery of `Session` rows left `running` by a Hub restart, against a real Postgres.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon/core';
import { LeaseService } from '../../src/lease/LeaseService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)(
  'SessionHistory.recoverOrphans (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let sessions: LeasedSessionService;

    before(() => {
      testDb = createTestDb('session_recovery_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.webhookEndpoint.deleteMany();
      await db.session.deleteMany();
      await db.build.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.device.create({
        data: {
          udid: 'pixel-9',
          host: 'mac-1',
          nodeId: 'node-1',
          name: 'Pixel 9 Pro XL',
          platform: 'android',
          sdk: '17',
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
        },
      });
      sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        history: new SessionHistory(db),
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
    });

    /** A Hub that has just restarted: a fresh history over the same database. */
    const recover = () => new SessionHistory(db).recoverOrphans();

    it('leaves a running session with an active ownership lease running', async () => {
      const created = await sessions.create(ME, { platformName: 'Android' });
      expect(created.status).to.equal('ALLOCATED');

      expect(await recover()).to.equal(0);
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'running', endTime: null, failureReason: null });
    });

    it('fails a running session whose lease has expired', async () => {
      await db.webhookEndpoint.create({
        data: {
          organizationId: ORG,
          name: 'ci',
          url: 'https://hooks.example.test/x',
          secret: 'not-a-real-secret',
          events: ['session_failed', 'session_stopped'],
          createdByType: 'user',
          createdById: 'tester',
        },
      });
      const created = await sessions.create(
        ME,
        { platformName: 'Android', 'xenon:build': 'nightly' },
        { ttlMs: 150 },
      );
      // Overdue but not swept: the lease row is still ACTIVE, as after a Hub that was down.
      await sleep(350);

      let failed: string[] = [];
      const history = new SessionHistory(db);
      history.onFailed = (id) => failed.push(id);
      expect(await history.recoverOrphans()).to.equal(1);
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'failed', failureReason: 'hub_restart' });
      expect(row.endTime).to.be.instanceOf(Date);
      expect(failed).to.deep.equal([created.sessionId]);

      // Announced like any failed end, in the organisation's outbox, once each.
      const sent = await db.webhookEndpointDelivery.findMany({ orderBy: { createdAt: 'asc' } });
      expect(sent.map((d: any) => d.event).sort()).to.deep.equal([
        'session_failed',
        'session_stopped',
      ]);
      for (const d of sent) {
        expect(d.organizationId).to.equal(ORG);
        expect(d.payload).to.include({
          sessionId: created.sessionId,
          status: 'failed',
          failureReason: 'hub_restart',
          buildName: 'nightly',
          udid: 'pixel-9',
          deviceName: 'Pixel 9 Pro XL',
          endTime: row.endTime.toISOString(),
        });
      }

      // Done once: a second start finds nothing left to recover.
      failed = [];
      expect(await history.recoverOrphans()).to.equal(0);
      expect(failed).to.deep.equal([]);
      expect(await db.webhookEndpointDelivery.count()).to.equal(2);
    });

    it('fails legacy rows with no lease and no v1 request', async () => {
      await db.session.create({
        data: {
          id: 'legacy-1',
          status: 'running',
          desiredCapabilities: '{}',
          sessionCapabilities: '{}',
          nodeId: 'legacy-node',
          hasLiveVideo: false,
          deviceUdid: 'emulator-5554',
          devicePlatform: 'android',
          deviceVersion: '14',
          startTime: new Date(),
        },
      });
      await db.session.create({
        data: {
          id: 'legacy-done',
          status: 'success',
          desiredCapabilities: '{}',
          sessionCapabilities: '{}',
          nodeId: 'legacy-node',
          hasLiveVideo: false,
          deviceUdid: 'emulator-5554',
          devicePlatform: 'android',
          deviceVersion: '14',
          startTime: new Date(),
          endTime: new Date(),
        },
      });

      expect(await recover()).to.equal(1);
      const row = await db.session.findUnique({ where: { id: 'legacy-1' } });
      expect(row).to.include({ status: 'failed', failureReason: 'hub_restart' });
      expect(row.endTime).to.be.instanceOf(Date);
      const done = await db.session.findUnique({ where: { id: 'legacy-done' } });
      expect(done).to.include({ status: 'success', failureReason: null });
    });
  },
);
