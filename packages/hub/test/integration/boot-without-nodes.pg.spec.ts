/**
 * A Hub with no XENON_NODE_TOKEN and no mutual-TLS listener, and no Node connected: it still
 * serves the v1 API the dashboard reads, and Nodes enroll with an organisation's single-use token.
 * The legacy Socket.io endpoints (/nodes and /dashboard namespaces) are gone.
 * Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import net from 'net';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { createHubServer, type HubServer } from '../../src/server';
import { FakeNode, HubRefused } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Hub without a Node token (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let server: HubServer;
    let port: number;
    const nodes: FakeNode[] = [];
    const API_KEY = 'boot-without-nodes-key';
    const auth = { 'X-Xenon-API-Key': API_KEY };

    before(async () => {
      testDb = createTestDb('boot_without_nodes');
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: null,
        apiKey: API_KEY,
        allowedOrigins: [],
        isMultiNode: false,
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });

    after(async () => {
      for (const node of nodes) await node.disconnect().catch(() => undefined);
      const settled = async () =>
        (await testDb.db.node.count({ where: { status: 'ONLINE' } })) === 0;
      for (let i = 0; i < 50 && !(await settled()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    const fakeNode = () => {
      const node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodes.push(node);
      return node;
    };

    it('boots and serves /xenon/api/v1/nodes with no XENON_NODE_TOKEN and no TLS listener', async () => {
      const res = await request(server).get(`${V1}/nodes`).set(auth).expect(200);
      expect(res.body).to.deep.equal([]);
      await request(server).get(`${V1}/devices`).set(auth).expect(200);
      await request(server).get(`${V1}/sessions`).set(auth).expect(200);
      await request(server).get(`${V1}/nodes`).expect(401);
    });

    it("enrolls a Node with its organisation's token and refuses any other token", async () => {
      const refused = await fakeNode()
        .connect({ name: 'mac-stranger', enrollmentToken: 'not-a-token' })
        .then(
          () => null,
          (err) => err,
        );
      expect(refused).to.be.instanceOf(HubRefused);

      const issued = await request(server)
        .post(`${V1}/node-enrollment-tokens`)
        .set(auth)
        .send({ name: 'boot test' })
        .expect(201);
      await fakeNode().connect({ name: 'mac-1', enrollmentToken: issued.body.token });
      const listed = await request(server).get(`${V1}/nodes`).set(auth).expect(200);
      expect(listed.body.map((n: { name: string }) => n.name)).to.deep.equal(['mac-1']);
    });

    it('serves no Socket.io: its HTTP path is 404 and its upgrades are closed', async () => {
      await request(server).get('/socket.io/?EIO=4&transport=polling').expect(404);
      await request(server).get('/socket.io/?EIO=4&transport=polling').set(auth).expect(404);
      // The legacy REST surface is gone too: a platform admin passes the guard to a 404.
      await request(server).get('/xenon/api/nodes').set(auth).expect(404);
      for (const path of ['/socket.io/?EIO=4&transport=websocket', '/no-such-channel']) {
        // An upgrade nobody serves must be closed, never left hanging.
        const closed = await new Promise<string>((resolve) => {
          const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(
              `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n` +
                'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
            );
          });
          let answer = '';
          socket.on('data', (d) => (answer += d.toString()));
          socket.on('close', () => resolve(answer.split('\r\n')[0] || 'closed'));
          socket.setTimeout(5_000, () => {
            resolve('still open');
            socket.destroy();
          });
        });
        expect(closed, path).to.not.equal('still open');
        expect(closed, path).to.not.match(/ 101 /);
      }
    });
  },
);
