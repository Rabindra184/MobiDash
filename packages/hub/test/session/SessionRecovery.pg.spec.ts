/**
 * Startup recovery of `Session` rows left `running` by a Hub restart, against a real Postgres.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseService } from '../../src/lease/LeaseService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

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
      const created = await sessions.create(ME, {
        platformName: 'Android',
        'xenon:build': 'nightly',
      });
      expect(created.status).to.equal('ALLOCATED');
      // Overdue but not swept: the lease row is still ACTIVE, as after a Hub that was down.
      // Expired by hand: a TTL short enough to wait out can also run out before create answers.
      await db.deviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 60_000) } });

      let failed: string[] = [];
      const audited: any[] = [];
      const history = new SessionHistory(db);
      history.onFailed = (id) => failed.push(id);
      history.audit = { record: async (event: any) => void audited.push(event) };
      expect(await history.recoverOrphans()).to.equal(1);
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'failed', failureReason: 'hub_restart' });
      expect(row.endTime).to.be.instanceOf(Date);
      // Written on the database clock in UTC, like every other stored time.
      expect(Math.abs(row.endTime.getTime() - Date.now())).to.be.below(60_000);
      expect(failed).to.deep.equal([created.sessionId]);

      // Its v1 request is over too, and the end is the Hub's in the audit trail.
      const request = await db.sessionRequest.findUnique({ where: { id: created.sessionId } });
      expect(request).to.include({ state: 'EXPIRED', failureReason: 'hub_restart' });
      expect(audited).to.have.length(1);
      expect(audited[0]).to.deep.include({
        orgId: ORG,
        action: 'session.end',
        actor: { type: 'system', id: 'hub' },
        target: { type: 'session', id: created.sessionId },
        detail: { reason: 'hub_restart', result: 'failed' },
      });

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

    it('closes a session whose lease ran out with nobody polling it, on a dispatch pass', async () => {
      const lapsed = await sessions.create(ME, { platformName: 'Android' });
      expect(lapsed.status).to.equal('ALLOCATED');
      await db.device.create({
        data: {
          udid: 'pixel-8',
          host: 'mac-1',
          nodeId: 'node-1',
          name: 'Pixel 8',
          platform: 'android',
          sdk: '16',
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
        },
      });
      const live = await sessions.create(ME, { platformName: 'Android' });
      expect(live.status).to.equal('ALLOCATED');

      // Expired only now: create() runs a pass of its own, which would close it first.
      await db.deviceLease.updateMany({
        where: { ownerId: lapsed.sessionId },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });

      // No get(), no sweep of leases: only the periodic pass.
      await sessions.dispatch();

      const row = await db.session.findUnique({ where: { id: lapsed.sessionId } });
      expect(row).to.include({ status: 'failed', failureReason: 'lease expired' });
      const request = await db.sessionRequest.findUnique({ where: { id: lapsed.sessionId } });
      expect(request).to.include({ state: 'EXPIRED', failureReason: 'lease expired' });

      const kept = await db.session.findUnique({ where: { id: live.sessionId } });
      expect(kept).to.include({ status: 'running', endTime: null });
      const keptRequest = await db.sessionRequest.findUnique({ where: { id: live.sessionId } });
      expect(keptRequest.state).to.equal('ALLOCATED');
    });

    it('leaves a session being ended to its end, even when a pass runs between release and finish', async () => {
      // Another Hub's dispatch pass runs in the gap after end() released the lease.
      const otherHub = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        history: new SessionHistory(db),
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
      class RacingLeases extends LeaseService {
        async release(...args: Parameters<LeaseService['release']>) {
          const released = await super.release(...args);
          await otherHub.dispatch();
          return released;
        }
      }
      const audited: any[] = [];
      const racing = new LeasedSessionService({
        leases: new RacingLeases(db),
        queue: new SessionQueue(db),
        history: new SessionHistory(db),
        audit: { record: async (event: any) => void audited.push(event) },
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
      const created = await racing.create(ME, { platformName: 'Android' });
      expect(created.status).to.equal('ALLOCATED');

      expect(await racing.end(created.sessionId, ORG, 'done', 'success')).to.equal(true);

      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'success', failureReason: null });
      const request = await db.sessionRequest.findUnique({ where: { id: created.sessionId } });
      expect(request.state).to.equal('ENDED');
      const ends = audited.filter((e) => e.action === 'session.end');
      expect(ends).to.have.length(1);
      expect(ends[0]).to.deep.include({ outcome: 'success' });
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
