/**
 * Session rows written for v1 sessions, against a real Postgres. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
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
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Session history (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let sessions: LeasedSessionService;
  let grant: () => Promise<Record<string, unknown>>;

  before(() => {
    testDb = createTestDb('history_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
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
    grant = async () => ({});
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
  });

  it('records a running session with its device and build, and closes it on end', async () => {
    const created = await sessions.create(ME, {
      platformName: 'Android',
      'xenon:build': 'nightly-42',
      'xenon:name': 'login flow',
    });
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({
      status: 'running',
      name: 'login flow',
      nodeId: 'node-1',
      deviceUdid: 'pixel-9',
      devicePlatform: 'android',
      deviceVersion: '17',
      deviceName: 'Pixel 9 Pro XL',
      buildId: 'build:nightly-42',
      endTime: null,
      organizationId: ORG,
    });
    expect(JSON.parse(row.desiredCapabilities)).to.include({ 'xenon:build': 'nightly-42' });
    expect((await db.build.findUnique({ where: { id: 'build:nightly-42' } })).name).to.equal(
      'nightly-42',
    );

    await sessions.end(created.sessionId, ORG);
    const ended = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(ended.status).to.equal('success');
    expect(ended.endTime).to.be.instanceOf(Date);
  });

  it('records a failed run with its reason, and never rewrites a closed row', async () => {
    const created = await sessions.create(ME, { platformName: 'Android' });
    await sessions.end(created.sessionId, ORG, 'assertion failed on checkout', 'failed');
    await sessions.end(created.sessionId, ORG, 'late duplicate', 'success');
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'assertion failed on checkout' });
    expect(row.buildId).to.equal(null);
  });

  it('records nothing for a request that never got a device', async () => {
    const queued = await sessions.create(ME, { platformName: 'iOS' });
    expect(queued.status).to.equal('QUEUED');
    await sessions.end(queued.sessionId, ORG);
    grant = async () => {
      throw new Error('refused');
    };
    const refused = await sessions.create(ME, { platformName: 'Android' });
    expect(refused.status).to.equal('FAILED');
    expect(await db.session.count()).to.equal(0);
  });

  it("keeps the client's result when a poll lands while the session is being ended", async () => {
    // A poll that arrives the moment the lease is released, before end() has settled the
    // request, must not take it for a lapsed lease and file the session as failed.
    let polled: string | undefined;
    class PollingLeases extends LeaseService {
      async release(...args: Parameters<LeaseService['release']>): Promise<boolean> {
        const released = await super.release(...args);
        if (polled) await sessions.get(polled, ORG);
        return released;
      }
    }
    sessions = new LeasedSessionService({
      leases: new PollingLeases(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
    const created = await sessions.create(ME, { platformName: 'Android' });
    polled = created.sessionId;

    expect(await sessions.end(created.sessionId, ORG, 'session_ended', 'success')).to.equal(true);

    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'success' });
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('ENDED');
  });

  it('closes the session with its result even when releasing the lease fails', async () => {
    // Once the request is ENDED no lapsed-session pass would close the row, so end() must.
    class FailingLeases extends LeaseService {
      async release(): Promise<boolean> {
        throw new Error('database went away');
      }
    }
    sessions = new LeasedSessionService({
      leases: new FailingLeases(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
    const created = await sessions.create(ME, { platformName: 'Android' });

    let thrown: unknown;
    await sessions.end(created.sessionId, ORG, 'checkout broke', 'failed').catch((err) => {
      thrown = err;
    });

    expect(thrown).to.be.instanceOf(Error);
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'checkout broke' });
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('ENDED');
  });

  it('marks a session failed when its lease runs out', async () => {
    const created = await sessions.create(ME, { platformName: 'Android' }, { ttlMs: 150 });
    await sleep(350);
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('EXPIRED');
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'lease expired' });
  });
});
