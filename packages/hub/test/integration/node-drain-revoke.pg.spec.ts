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
import { ReservationManager } from '../../src/reservation/ReservationManager';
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
        data: {
          id: nodeId,
          name: NAME,
          organizationId: ORG,
          status: 'ONLINE',
          // Without one, the gateway's start-up sweep may take it for silent and disconnect it.
          lastHeartbeatAt: new Date(),
        },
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

      it('stores a reason the database can take, whatever it was sent', async () => {
        // A NUL, and a surrogate pair that a plain cut at 200 would split.
        await admin.drain(ORG, nodeId, `os\u0000 update`);
        expect((await node()).drainReason).to.equal('os update');

        await admin.drain(ORG, nodeId, `${'a'.repeat(199)}\u{1F4F1}`);
        expect((await node()).drainReason).to.equal('a'.repeat(199));
      });

      it('says why a reservation is refused', async () => {
        await admin.drain(ORG, nodeId);

        const refused = await new ReservationManager(leases, db)
          .reserve(ORG, PHONE, 'alice', '1h')
          .then(
            () => '',
            (err: Error) => err.message,
          );

        expect(refused).to.equal(`Device ${PHONE}'s Node is draining. Cannot reserve.`);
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

      it('ends a grant that was still committing when the Node was revoked', async () => {
        let granting!: () => void;
        let finish!: () => void;
        const started = new Promise<void>((resolve) => (granting = resolve));
        const gate = new Promise<void>((resolve) => (finish = resolve));
        // A real reservation, held open inside its transaction, its device row locked.
        const grant = leases.reserve({
          udid: PHONE,
          reservedBy: 'alice',
          organizationId: ORG,
          ttlMs: 60_000,
          onReserved: async () => {
            granting();
            await gate;
          },
        });
        await started;

        const revoke = admin.revoke(ORG, nodeId);
        await new Promise((resolve) => setTimeout(resolve, 500));
        finish();
        const [reserved] = await Promise.all([grant, revoke]);

        const lease = await db.deviceLease.findUnique({ where: { id: reserved!.lease.id } });
        expect(lease.state).to.equal('RELEASED');
        expect(lease.releaseReason).to.equal('node_revoked');
      });

      it('has the lease sweep end a lease that slipped onto a revoked Node', async () => {
        const held = await acquire(PHONE);
        // As a grant that began before the revocation and landed after its leases were ended.
        await db.node.update({ where: { id: nodeId }, data: { revokedAt: new Date() } });

        await leases.expireDue();

        const lease = await db.deviceLease.findUnique({ where: { id: held!.lease.id } });
        expect(lease.state).to.equal('RELEASED');
        expect(lease.releaseReason).to.equal('node_revoked');
      });

      it('ends every lease of a connected Node with several devices', async () => {
        for (let round = 0; round < 5; round++) {
          const fake = await enrolled();
          await registry.reconcile({ id: nodeId, name: NAME }, [
            reported(PHONE),
            reported(OTHER_PHONE),
          ]);
          const held = [await acquire(PHONE), await reserve(OTHER_PHONE)];
          const closed = once(gateway, 'node:down');

          await admin.revoke(ORG, nodeId);
          await closed;

          for (const lease of held) {
            const row = await db.deviceLease.findUnique({ where: { id: lease!.lease.id } });
            expect(row.releaseReason).to.equal('node_revoked');
          }
          const devices = await db.device.findMany({ where: { nodeId } });
          expect(devices.map((d: any) => d.connectionState)).to.deep.equal([
            'DISCONNECTED',
            'DISCONNECTED',
          ]);
          await fake.disconnect().catch(() => undefined);
        }
      });

      it('forgets the capture certificate and the drain, so a restored Node starts clean', async () => {
        await db.node.update({ where: { id: nodeId }, data: { captureCaPem: 'a certificate' } });
        await admin.drain(ORG, nodeId, 'suspect host');

        await admin.revoke(ORG, nodeId);

        expect(await node()).to.include({
          captureCaPem: null,
          drainedAt: null,
          drainReason: null,
        });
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
