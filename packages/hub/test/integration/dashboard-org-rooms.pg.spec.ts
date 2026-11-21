/**
 * The real Hub's /dashboard namespace keeps tenants apart: a legacy `node:dead` broadcast (default
 * organisation) reaches a default-organisation socket and never an org-B socket. Skipped unless
 * XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import type http from 'http';
import type { AddressInfo } from 'net';
import { io as clientIo, type Socket as ClientSocket } from 'socket.io-client';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'test-api-key';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Hub /dashboard org rooms (real server, real Postgres)',
  function () {
    this.timeout(90_000);

    let testDb: TestDb;
    let server: http.Server;
    let url: string;
    const sockets: ClientSocket[] = [];

    function connect(key: string): Promise<ClientSocket> {
      return new Promise((resolve, reject) => {
        const s = clientIo(`${url}/dashboard`, {
          transports: ['websocket'],
          reconnection: false,
          auth: { key },
        });
        sockets.push(s);
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    }

    before(async () => {
      testDb = createTestDb('dash_rooms_test');
      const db = testDb.db;
      await db.organization.create({ data: { id: 'org_b', name: 'Org B', slug: 'org-b' } });
      const sa = await db.serviceAccount.create({
        data: { organizationId: 'org_b', name: 'sa-b', role: 'engineer', createdBy: 'test' },
      });
      const { key } = await new ApiKeyService(db).create({
        orgId: 'org_b',
        owner: { type: 'service_account', id: sa.id },
        name: 'k',
        scopes: 'all',
      });
      orgBKey = key;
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
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    let orgBKey: string;

    after(async () => {
      sockets.forEach((s) => s.close());
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    it('delivers node:dead to a default-org socket and not to an org-B socket', async () => {
      const defaultSock = await connect(API_KEY);
      const orgBSock = await connect(orgBKey);
      const gotDefault: any[] = [];
      const gotB: any[] = [];
      defaultSock.on('node:dead', (d) => gotDefault.push(d));
      orgBSock.on('node:dead', (d) => gotB.push(d));

      // A legacy Node that registers and then goes silent is declared dead (15 s timeout, 5 s sweep).
      const node = clientIo(`${url}/nodes`, { transports: ['websocket'], reconnection: false });
      sockets.push(node);
      await new Promise<void>((resolve) => node.on('connect', () => resolve()));
      node.emit('node:register', { nodeId: 'n-legacy', host: 'h', port: 1, devices: [] });

      for (let i = 0; i < 300 && gotDefault.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 300));
      expect(gotDefault.map((d) => d.nodeId)).to.deep.equal(['n-legacy']);
      expect(gotB).to.deep.equal([]);
    });
  },
);
