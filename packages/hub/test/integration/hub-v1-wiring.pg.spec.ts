/**
 * The real Hub server with the v1 gateway wired in: a fake Node enrolls over /ws/nodes and a
 * client leases its device through REST. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import type http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

(TEST_DATABASE_URL ? describe : describe.skip)('Hub server v1 wiring (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let server: http.Server;
  let node: FakeNode;
  const API_KEY = 'test-api-key';

  before(async () => {
    testDb = createTestDb('hub_wiring_test');
    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: 'enroll-me',
      apiKey: API_KEY,
      allowedOrigins: [],
      isMultiNode: true,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
  });

  after(async () => {
    await node?.crash();
    // Let the Hub finish recording the disconnect before the schema goes away.
    for (
      let i = 0;
      i < 50 && (await testDb.db.node.count({ where: { status: 'ONLINE' } })) > 0;
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    if (testDb) await testDb.drop();
  });

  it('enrolls a Node, leases its device over REST and frees it again', async () => {
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
    node.inventory([{ udid: 'pixel-9', os_version: '17' }]);
    for (let i = 0; i < 50 && (await testDb.db.device.count()) === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const body = { capabilities: { platformName: 'Android', 'appium:platformVersion': '17' } };
    await request(server).post('/xenon/api/v1/sessions').send(body).expect(401);

    const created = await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', API_KEY)
      .send(body)
      .expect(201);
    expect(created.body).to.include({ status: 'ALLOCATED' });
    expect(created.body.device.udid).to.equal('pixel-9');
    expect(created.body.fencingToken).to.match(/^[0-9]+$/);
    expect(node.commands[0]).to.include({
      command_type: 'lease.grant',
      fencing_token: created.body.fencingToken,
    });

    const queued = await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', API_KEY)
      .send(body)
      .expect(202);
    expect(queued.body.status).to.equal('QUEUED');

    const sessionUrl = `/xenon/api/v1/sessions/${created.body.sessionId}`;
    await request(server).post(`${sessionUrl}/renew`).set('X-Xenon-API-Key', API_KEY).expect(200);
    await request(server).delete(sessionUrl).set('X-Xenon-API-Key', API_KEY).expect(204);
    await request(server).delete(sessionUrl).set('X-Xenon-API-Key', API_KEY).expect(404);
    await request(server).post(`${sessionUrl}/renew`).set('X-Xenon-API-Key', API_KEY).expect(409);
    expect(node.commands.map((c) => c.command_type)).to.deep.equal(['lease.grant', 'lease.end']);

    await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', API_KEY)
      .send(body)
      .expect(201);
  });
});
