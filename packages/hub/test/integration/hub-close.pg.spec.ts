/**
 * Closing a Hub undoes what createHubServer started: its EventBus listeners and its intervals.
 * A Hub left running after its suite once answered a later suite's events against a dropped schema.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import type http from 'http';
import { EventBus, WebhookEventTypes } from '@xenon/core';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const listenerCount = () =>
  Object.values(WebhookEventTypes).reduce(
    (sum, type) => sum + EventBus.listenerCount(type as string),
    0,
  );

const timeoutCount = () =>
  (process as any).getActiveResourcesInfo().filter((r: string) => r === 'Timeout').length;

(TEST_DATABASE_URL ? describe : describe.skip)('Hub close (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;

  before(() => {
    testDb = createTestDb('hub_close_test');
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  for (const isMultiNode of [false, true]) {
    it(`removes its EventBus listeners and stops its intervals (multi-node: ${isMultiNode})`, async () => {
      // Let timers of earlier work (ts-node, Prisma start-up) settle before taking the baseline.
      await sleep(50);
      const listenersBefore = listenerCount();
      const timersBefore = timeoutCount();

      const server: http.Server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: isMultiNode ? 'enroll-me' : null,
        apiKey: 'hub-close-key',
        allowedOrigins: [],
        isMultiNode,
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      // Non-vacuous: the Hub really subscribed and really started timers.
      expect(listenerCount(), 'listeners added by the Hub').to.be.greaterThan(listenersBefore);
      expect(timeoutCount(), 'intervals started by the Hub').to.be.greaterThan(timersBefore);

      await new Promise((resolve) => server.close(resolve));
      await sleep(50);
      expect(listenerCount(), 'EventBus listeners after close').to.equal(listenersBefore);
      expect(timeoutCount(), 'timers after close').to.be.at.most(timersBefore);
    });
  }
});
