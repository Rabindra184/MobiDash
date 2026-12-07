/**
 * Draining and revoking a Node (ADR-0063). Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { NodeAdminService } from '../../src/node-gateway/NodeAdminService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const TOKEN = 'drain-revoke-token';
const NAME = 'mac-drain';
const PHONE = 'R58M00063';
const OTHER_PHONE = 'R58M00064';
const reported = (udid: string) => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready: true,
  device_type: 'real' as const,
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Draining and revoking a Node (real Postgres)',
  function () {
    this.timeout(60_000);

    let testDb: TestDb;
    let db: any;
    let registry: DeviceRegistry;
    let leases: LeaseService;
    let gateway: NodeGateway;
    let admin: NodeAdminService;
    let server: http.Server;
    let url: string;
    let nodeId: string;
    const audited: any[] = [];
    const fakes: FakeNode[] = [];

    const acquire = (udid = PHONE, extra: Record<string, unknown> = {}) =>
      leases.acquire({
        owner: { type: 'session', id: `s-${Math.random()}` },
        ttlMs: 60_000,
        udid,
        organizationId: ORG,
        ...extra,
      });
    const reserve = (udid = PHONE) =>
      leases.reserve({ udid, reservedBy: 'alice', organizationId: ORG, ttlMs: 60_000 });
    const node = () => db.node.findUnique({ where: { id: nodeId } });

    async function connect(identity: Record<string, string>): Promise<FakeNode> {
      const fake = new FakeNode(url);
      fakes.push(fake);
      await fake.connect({ name: NAME, ...identity });
      return fake;
    }

    before(() => {
      testDb = createTestDb('node_drain_revoke_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      audited.length = 0;
      registry = new DeviceRegistry(db);
      leases = new LeaseService(db);
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`;
      gateway = new NodeGateway({ db, enrollmentToken: TOKEN });
      gateway.attach(server);
      admin = new NodeAdminService(db, leases, gateway, {
        record: async (event: any) => void audited.push(event),
      });
      nodeId = 'node-drain';
      await db.node.create({
        data: { id: nodeId, name: NAME, organizationId: ORG, status: 'ONLINE' },
      });
      await registry.reconcile({ id: nodeId, name: NAME }, [
        reported(PHONE),
        reported(OTHER_PHONE),
      ]);
    });

    afterEach(async () => {
      for (const fake of fakes.splice(0)) await fake.disconnect().catch(() => undefined);
      await gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    describe('drain', () => {
      it('grants no session and no reservation on its devices, until undrained', async () => {
        await admin.drain(ORG, nodeId, 'os update');

        expect(await acquire()).to.equal(null);
        expect(await reserve()).to.equal(null);
        expect((await node()).drainReason).to.equal('os update');

        await admin.undrain(ORG, nodeId);

        expect(await acquire()).to.not.equal(null);
        expect((await node()).drainedAt).to.equal(null);
      });

      it('leaves what is already held, and does not give a reserver a new session', async () => {
        const held = await acquire(PHONE);
        const reserved = await reserve(OTHER_PHONE);

        await admin.drain(ORG, nodeId);

        for (const lease of [held!, reserved!]) {
          const row = await db.deviceLease.findUnique({ where: { id: lease.lease.id } });
          expect(row.state).to.equal('ACTIVE');
        }
        const own = await acquire(OTHER_PHONE, { reservedBy: 'alice' });
        expect(own).to.equal(null);
      });

      it('still counts a draining device as one that could serve, so a request waits', async () => {
        await admin.drain(ORG, nodeId);

        const result = await leases.acquireGroup({
          organizationId: ORG,
          members: [{ owner: { type: 'session', id: 'waiting' }, udid: PHONE }],
          ttlMs: 60_000,
        });

        expect(result.granted).to.equal(null);
        expect((result as { feasible: boolean }).feasible).to.equal(true);
      });

      it('is audited, and is unknown to another organisation', async () => {
        expect(await admin.drain('org_other', nodeId)).to.equal(null);
        expect((await node()).drainedAt).to.equal(null);

        await admin.drain(ORG, nodeId);

        expect(audited.map((e) => e.action)).to.deep.equal(['node.drain']);
      });
    });

    describe('revoke', () => {
      async function enrolled(): Promise<FakeNode> {
        await db.deviceLease.deleteMany();
        await db.device.deleteMany();
        await db.node.deleteMany();
        const fake = await connect({ enrollmentToken: TOKEN });
        nodeId = fake.nodeId!;
        await registry.reconcile({ id: nodeId, name: NAME }, [reported(PHONE)]);
        return fake;
      }

      it('drops the connection, ends its leases and refuses the old credential', async () => {
        const fake = await enrolled();
        const credential = fake.credential!;
        const held = await acquire(PHONE);
        const closed = once(gateway, 'node:down');

        await admin.revoke(ORG, nodeId);
        await closed;

        expect(gateway.isConnected(nodeId)).to.equal(false);
        const lease = await db.deviceLease.findUnique({ where: { id: held!.lease.id } });
        expect(lease.state).to.equal('RELEASED');
        expect(lease.releaseReason).to.equal('node_revoked');
        const row = await node();
        expect(row.credentialHash).to.equal(null);
        expect(row.status).to.equal('OFFLINE');
        let refused: Error | null = null;
        await connect({ nodeId, credential }).catch((err) => (refused = err));
        expect(String(refused)).to.contain('unauthorized');
        expect(audited.map((e) => e.action)).to.deep.equal(['node.revoke']);
      });

      it('refuses to enroll the revoked name again until it is restored', async () => {
        await enrolled();
        await admin.revoke(ORG, nodeId);

        let refused: Error | null = null;
        await connect({ enrollmentToken: TOKEN }).catch((err) => (refused = err));
        expect(String(refused)).to.contain('revoked');
        expect((await node()).credentialHash).to.equal(null);

        await admin.restore(ORG, nodeId);
        const back = await connect({ enrollmentToken: TOKEN });

        expect(back.nodeId).to.equal(nodeId);
      });

      it('grants nothing on its devices even while they still look connected', async () => {
        await db.node.update({ where: { id: nodeId }, data: { revokedAt: new Date() } });

        expect(await acquire()).to.equal(null);
        expect(await reserve()).to.equal(null);
      });

      it('is unknown to another organisation', async () => {
        await enrolled();

        expect(await admin.revoke('org_other', nodeId)).to.equal(null);

        expect((await node()).revokedAt).to.equal(null);
        expect(gateway.isConnected(nodeId)).to.equal(true);
      });
    });
  },
);
