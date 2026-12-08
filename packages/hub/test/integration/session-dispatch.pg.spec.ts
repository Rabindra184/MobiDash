/**
 * How long a caller of the queue waits while others keep asking, against a real Postgres.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ME = { orgId: DEFAULT_ORG_ID, actor: { type: 'user' as const, id: 'tester' } };
const ANDROID = { platformName: 'Android' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** `answered`, or `waiting` once `ms` have passed without an answer. */
const within = (ms: number, answer: Promise<unknown>) =>
  Promise.race([answer.then(() => 'answered'), sleep(ms).then(() => 'waiting')]);

(TEST_DATABASE_URL ? describe : describe.skip)('Session dispatch (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let queue: SessionQueue;
  let sessions: LeasedSessionService;
  /** Passes begun; each takes at least `passMs`. */
  let passes: number;
  let passMs: number;
  const PASS_MS = 100;

  before(() => {
    testDb = createTestDb('dispatch_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    passes = 0;
    passMs = PASS_MS;
    queue = new SessionQueue(db);
    const claim = queue.claimNext.bind(queue);
    queue.claimNext = async (...args) => {
      if (!args[0].length) {
        passes++;
        await sleep(passMs);
      }
      return claim(...args);
    };
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue,
      gateway: { sendCommand: async () => ({}) as any },
    });
  });

  afterEach(async () => {
    sessions.stop();
    // Let a running pass finish before the next test empties the table.
    await sessions.dispatch().catch(() => undefined);
  });

  it('answers a caller while others keep asking faster than a pass takes', async () => {
    // The timer a Hub runs, here firing several times within every pass.
    sessions.start(undefined, PASS_MS / 4);
    expect(await within(2_000, sessions.create(ME, ANDROID))).to.equal('answered');
    const [request] = await db.sessionRequest.findMany();
    expect(await within(2_000, sessions.end(request.id, ME.orgId))).to.equal('answered');
    expect(await within(2_000, sessions.dispatch())).to.equal('answered');
  });

  it('answers only once a pass that began after the call has finished', async () => {
    const first = sessions.dispatch();
    await sleep(PASS_MS / 2);
    const second = sessions.dispatch();
    await first;
    expect(passes).to.equal(1);
    expect(await within(PASS_MS / 2, second)).to.equal('waiting');
    await second;
    expect(passes).to.equal(2);
  });

  it('folds every call made during one pass into the next', async () => {
    const first = sessions.dispatch();
    await sleep(PASS_MS / 2);
    await Promise.all([first, sessions.dispatch(), sessions.dispatch(), sessions.dispatch()]);
    expect(passes).to.equal(2);
  });

  it('runs the next pass for its callers when the one before it fails', async () => {
    const claim = queue.claimNext;
    queue.claimNext = async (...args) => {
      const result = await claim(...args);
      if (passes === 1) throw new Error('database went away');
      return result;
    };
    const first = sessions.dispatch().then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    await sleep(PASS_MS / 2);
    const second = sessions.dispatch();
    expect(await first).to.equal('database went away');
    await second;
    expect(passes).to.equal(2);
  });

  it('leaves what arrives during a pass to the next one, so a pass always ends', async () => {
    const enqueue = (id: string) =>
      queue.enqueue({
        organizationId: ME.orgId,
        id,
        capabilities: ANDROID,
        leaseTtlMs: 60_000,
        queueTimeoutMs: 60_000,
      });
    await enqueue('first');
    const claim = queue.claimNext;
    const claimed: string[] = [];
    // Another request arrives every time one is taken up.
    queue.claimNext = async (...args) => {
      const request = await claim(...args);
      if (request) {
        claimed.push(request.id);
        if (claimed.length < 10) {
          await sleep(5);
          await enqueue(`arrival-${claimed.length}`);
        }
      }
      return request;
    };
    await sessions.dispatch();
    expect(claimed).to.deep.equal(['first']);
    await sessions.dispatch();
    expect(claimed).to.deep.equal(['first', 'first', 'arrival-1']);
  });

  it('ends a session without waiting for a long pass over the queue', async () => {
    await db.device.create({
      data: {
        udid: 'a',
        host: 'mac-1',
        nodeId: 'node-1',
        name: 'a',
        platform: 'android',
        sdk: '17',
        lifecycleState: 'AVAILABLE',
        connectionState: 'CONNECTED',
      },
    });
    const held = await sessions.create(ME, ANDROID);
    expect(held.status).to.equal('ALLOCATED');
    passMs = 3_000;
    const started = Date.now();
    expect(await sessions.end(held.sessionId, ME.orgId)).to.equal(true);
    expect(Date.now() - started).to.be.below(2_000);
  });
});
