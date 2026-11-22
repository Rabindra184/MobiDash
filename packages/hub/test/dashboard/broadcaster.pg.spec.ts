/**
 * Dashboard realtime rooms are per organisation: two Socket.io clients authenticated with real
 * API keys from different organisations. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io as clientIo, type Socket as ClientSocket } from 'socket.io-client';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { socketAuth } from '../../src/auth/socketAuth';
import { DashboardBroadcaster, joinOrgRoom } from '../../src/dashboard/DashboardBroadcaster';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_B = 'org_b';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'DashboardBroadcaster rooms (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let server: http.Server;
    let io: Server;
    let broadcaster: DashboardBroadcaster;
    let clientA: ClientSocket;
    let clientB: ClientSocket;
    const received: Record<'a' | 'b', any[]> = { a: [], b: [] };

    async function mintKey(keys: ApiKeyService, db: any, orgId: string): Promise<string> {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${orgId}`, role: 'engineer', createdBy: 'test' },
      });
      const { key } = await keys.create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: 'k',
        scopes: 'all',
      });
      return key;
    }

    function connect(url: string, key: string): Promise<ClientSocket> {
      return new Promise((resolve, reject) => {
        const s = clientIo(`${url}/dashboard`, {
          transports: ['websocket'],
          reconnection: false,
          auth: { key },
        });
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    }

    const settle = () => new Promise((r) => setTimeout(r, 150));

    before(async () => {
      testDb = createTestDb('broadcaster_test');
      const db = testDb.db;
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
      const keys = new ApiKeyService(db);
      const keyA = await mintKey(keys, db, DEFAULT_ORG_ID);
      const keyB = await mintKey(keys, db, ORG_B);

      server = http.createServer();
      io = new Server(server);
      const ns = io.of('/dashboard');
      ns.use(socketAuth(new PrincipalResolver({ bootstrapKey: null, devMode: false, keys })));
      ns.on('connection', joinOrgRoom);
      broadcaster = new DashboardBroadcaster(io);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      clientA = await connect(url, keyA);
      clientB = await connect(url, keyB);
      clientA.on('session_started', (d) => received.a.push(d));
      clientB.on('session_started', (d) => received.b.push(d));
    });

    after(async () => {
      clientA?.close();
      clientB?.close();
      io?.close();
      if (testDb) await testDb.drop();
    });

    beforeEach(() => {
      received.a.length = 0;
      received.b.length = 0;
    });

    it('delivers an event for org A to client A only', async () => {
      broadcaster.emitSessionStarted(DEFAULT_ORG_ID, { id: 'for-a' });
      await settle();
      expect(received.a.map((d) => d.id)).to.deep.equal(['for-a']);
      expect(received.b).to.deep.equal([]);
    });

    it('delivers an event for org B to client B only', async () => {
      broadcaster.emitSessionStarted(ORG_B, { id: 'for-b' });
      await settle();
      expect(received.b.map((d) => d.id)).to.deep.equal(['for-b']);
      expect(received.a).to.deep.equal([]);
    });
  },
);
