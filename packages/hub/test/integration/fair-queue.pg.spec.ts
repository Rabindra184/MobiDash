/**
 * Fair scheduling across teams (SCH-013, docs/adr/0056) against a real Postgres: the order the
 * queue serves waiting requests in, and that every "ahead of me" answer agrees with it. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;

(TEST_DATABASE_URL ? describe : describe.skip)('Fair queue (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let queue: SessionQueue;

  before(() => {
    testDb = createTestDb('fair_queue_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionRequest.deleteMany();
    queue = new SessionQueue(db);
  });

  const add = (id: string, team?: string, priority = 0) =>
    queue.enqueue({
      id,
      capabilities: team ? { 'xenon:team': team } : {},
      leaseTtlMs: 60_000,
      queueTimeoutMs: 600_000,
      organizationId: ORG,
      priority,
    });

  /** Claim everything in the order the queue offers it. */
  async function drain(): Promise<string[]> {
    const order: string[] = [];
    for (;;) {
      const next = await queue.claimNext(order);
      if (!next) return order;
      order.push(next.id);
    }
  }

  it("serves a later team's request between a burst of another team's, not after it", async () => {
    for (const n of [1, 2, 3, 4, 5]) await add(`a${n}`, 'team-a');
    await add('b1', 'team-b');
    const order = await drain();
    expect(order.slice(0, 2)).to.deep.equal(['a1', 'b1']);
    expect(order.slice(2)).to.deep.equal(['a2', 'a3', 'a4', 'a5']);
  });

  it('keeps one team in arrival order, and an unnamed team is one team of its own', async () => {
    await add('x1');
    await add('x2');
    await add('a1', 'team-a');
    await add('x3');
    const order = await drain();
    expect(order.indexOf('x1')).to.be.lessThan(order.indexOf('x2'));
    expect(order.indexOf('x2')).to.be.lessThan(order.indexOf('x3'));
    expect(order.indexOf('a1')).to.be.lessThan(order.indexOf('x2'));
  });

  it("does not push a team's place back for requests that are no longer waiting", async () => {
    await add('a1', 'team-a');
    await queue.finish('a1', ['QUEUED'], 'CANCELLED', 'done');
    await add('a2', 'team-a');
    await add('b1', 'team-b');
    expect(await drain()).to.deep.equal(['a2', 'b1']);
  });

  it('always serves a higher priority first, whatever the team', async () => {
    for (const n of [1, 2]) await add(`a${n}`, 'team-a');
    await add('b1', 'team-b');
    await add('a-urgent', 'team-a', 10);
    const order = await drain();
    expect(order[0]).to.equal('a-urgent');
  });

  it('says a request is ahead only when the queue serves it first, as positionOf and holds', async () => {
    for (const n of [1, 2, 3]) await add(`a${n}`, 'team-a');
    await add('b1', 'team-b');
    const order = await drain();
    // Put everything back in line, then ask for each request's position.
    await db.sessionRequest.updateMany({ data: { state: 'QUEUED', claimedAt: null } });
    for (const [index, id] of order.entries()) {
      // The front of the line is answered as null, which callers read as 0.
      expect((await queue.positionOf(id)) ?? 0, id).to.equal(index);
    }
  });

  it('places a group as one slot of its team', async () => {
    await queue.enqueueGroup({
      groupId: 'g1',
      queueTimeoutMs: 600_000,
      leaseTtlMs: 60_000,
      organizationId: ORG,
      members: [
        { id: 'g1-0', role: 'a', capabilities: { 'xenon:team': 'team-a' } },
        { id: 'g1-1', role: 'b', capabilities: { 'xenon:team': 'team-a' } },
      ],
    });
    await add('a1', 'team-a');
    await add('b1', 'team-b');
    const order = await drain();
    expect(order).to.deep.equal(['g1-0', 'b1', 'a1']);
  });

  it('stops saying a request waits for its team once it goes back in line another way', async () => {
    await add('a1', 'team-a');
    for (const back of [
      async () => queue.recordFailedGrant('a1', 'node refused', 5),
      async () => queue.requeueAbandoned(-1),
    ]) {
      await queue.claimNext([]);
      await queue.unclaim('a1', 'team_limit');
      expect((await queue.get('a1'))!.waitingFor).to.equal('team_limit');
      await queue.claimNext([]);
      await back();
      expect((await queue.get('a1'))!.waitingFor).to.equal(null);
    }
  });
});
