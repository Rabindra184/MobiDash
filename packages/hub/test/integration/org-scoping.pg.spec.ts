/**
 * Leases, the session queue and session history are scoped by organisation, against a real
 * Postgres with two fake Nodes. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import type { Principal } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type { AllocatedSession } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = 'org_b';
const ANDROID = { platformName: 'Android' };

function principalOf(orgId: string, userId: string): Principal {
  return {
    orgId,
    actor: { type: 'user', id: userId },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}

(TEST_DATABASE_URL ? describe : describe.skip)('Organisation scoping (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let nodeA: FakeNode;
  let nodeB: FakeNode;
  let leases: LeaseService;
  let sessions: LeasedSessionService;
  const alice = principalOf(ORG_A, 'alice');
  const bob = principalOf(ORG_B, 'bob');

  async function report(node: FakeNode, udid: string): Promise<void> {
    const stored = once(gateway, 'inventory');
    node.inventory([{ udid, platform: 'android' }]);
    await stored;
  }

  before(async () => {
    testDb = createTestDb('org_scoping_test');
    db = testDb.db;
    await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.node.deleteMany();
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 300 });
    gateway.attach(server);
    nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await nodeA.connect({ name: 'mac-a', enrollmentToken: 'enroll' });
    nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await nodeB.connect({ name: 'mac-b', enrollmentToken: 'enroll' });
    await report(nodeA, 'pixel-a');
    await report(nodeB, 'pixel-b');
    // Org B owns its Node and that Node's device.
    await db.node.update({ where: { id: nodeB.nodeId }, data: { organizationId: ORG_B } });
    await db.device.updateMany({ where: { udid: 'pixel-b' }, data: { organizationId: ORG_B } });
    leases = new LeaseService(db);
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      gateway,
      commandTimeoutMs: 1_000,
    });
  });

  afterEach(async () => {
    sessions.stop();
    await nodeA.crash();
    await nodeB.crash();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  });

  it("never gives a session another organisation's device; it waits instead", async () => {
    const ofB = (await sessions.create(bob, ANDROID)) as AllocatedSession;
    expect(ofB.status).to.equal('ALLOCATED');
    expect(ofB.device.udid).to.equal('pixel-b');

    // Org A's device is free, but org B's second request must not get it.
    const second = await sessions.create(bob, ANDROID);
    expect(second.status).to.equal('QUEUED');
    await sessions.dispatch();
    expect((await sessions.get(second.sessionId, ORG_B))!.status).to.equal('QUEUED');

    const ofA = (await sessions.create(alice, ANDROID)) as AllocatedSession;
    expect(ofA.status).to.equal('ALLOCATED');
    expect(ofA.device.udid).to.equal('pixel-a');

    const lease = await db.deviceLease.findFirst({ where: { ownerId: ofB.sessionId } });
    expect(lease.organizationId).to.equal(ORG_B);
    const request = await db.sessionRequest.findUnique({ where: { id: second.sessionId } });
    expect(request).to.include({
      organizationId: ORG_B,
      createdByType: 'user',
      createdById: 'bob',
    });
  });

  it("counts only the organisation's own requests in a queue position", async () => {
    expect((await sessions.create(bob, ANDROID)).status).to.equal('ALLOCATED');
    expect((await sessions.create(alice, ANDROID)).status).to.equal('ALLOCATED');
    const a1 = await sessions.create(alice, ANDROID);
    const a2 = await sessions.create(alice, ANDROID);
    expect([a1.status, a2.status]).to.deep.equal(['QUEUED', 'QUEUED']);

    // Org A's waiting requests never compete for org B's device, and must not be visible.
    const b1 = await sessions.create(bob, ANDROID);
    expect(b1).to.include({ status: 'QUEUED', position: 0 });
    expect(await sessions.get(a2.sessionId, ORG_A)).to.include({ position: 1 });
  });

  it("does not show, renew or end another organisation's session", async () => {
    const ofA = (await sessions.create(alice, ANDROID)) as AllocatedSession;
    expect(ofA.status).to.equal('ALLOCATED');

    expect(await sessions.get(ofA.sessionId, ORG_B)).to.equal(null);
    expect(await sessions.renew(ofA.sessionId, ORG_B)).to.equal(null);
    expect(await sessions.end(ofA.sessionId, ORG_B)).to.equal(false);
    expect((await sessions.get(ofA.sessionId, ORG_A))!.status).to.equal('ALLOCATED');

    // A queued request cannot be cancelled from another organisation either.
    const waiting = await sessions.create(alice, ANDROID);
    expect(waiting.status).to.equal('QUEUED');
    expect(await sessions.end(waiting.sessionId, ORG_B)).to.equal(false);
    expect((await sessions.get(waiting.sessionId, ORG_A))!.status).to.equal('QUEUED');

    expect(await leases.findActiveByOwner(ORG_B, { type: 'session', id: ofA.sessionId })).to.equal(
      null,
    );
    expect(
      await leases.findActiveByOwner(ORG_A, { type: 'session', id: ofA.sessionId }),
    ).to.not.equal(null);
  });

  it('records the creating organisation in session history', async () => {
    const ofB = await sessions.create(bob, { ...ANDROID, 'xenon:build': 'nightly' });
    const ofA = await sessions.create(alice, { ...ANDROID, 'xenon:build': 'nightly' });
    const rowB = await db.session.findUnique({ where: { id: ofB.sessionId } });
    const rowA = await db.session.findUnique({ where: { id: ofA.sessionId } });
    expect(rowB.organizationId).to.equal(ORG_B);
    expect(rowA.organizationId).to.equal(ORG_A);
    // The same build name in two organisations is two builds, each in its own organisation.
    expect(rowA.buildId).to.not.equal(rowB.buildId);
    expect((await db.build.findUnique({ where: { id: rowB.buildId } })).organizationId).to.equal(
      ORG_B,
    );
    expect((await db.build.findUnique({ where: { id: rowA.buildId } })).organizationId).to.equal(
      ORG_A,
    );
  });

  it("lists only the organisation's own reservations", async () => {
    const heldByA = await leases.reserve({
      organizationId: ORG_A,
      udid: 'pixel-a',
      reservedBy: 'alice',
      ttlMs: 60_000,
    });
    expect(heldByA).to.not.equal(null);
    expect(heldByA!.lease).to.include({ ownerId: 'alice' });
    // A device of org B cannot be reserved for org A.
    expect(
      await leases.reserve({
        organizationId: ORG_A,
        udid: 'pixel-b',
        reservedBy: 'alice',
        ttlMs: 60_000,
      }),
    ).to.equal(null);

    expect(await leases.listActive(ORG_B, 'RESERVATION')).to.deep.equal([]);
    const ofA = await leases.listActive(ORG_A, 'RESERVATION');
    expect(ofA.map((r) => r.device.udid)).to.deep.equal(['pixel-a']);
    const stored = await db.deviceLease.findUnique({ where: { id: heldByA!.lease.id } });
    expect(stored.organizationId).to.equal(ORG_A);
  });
});

/**
 * The real Hub: devices, maintenance, reservations and stream viewers answer only within the
 * caller's organisation. Another organisation's udid is 404, as if it did not exist.
 */
(TEST_DATABASE_URL ? describe : describe.skip)(
  'Organisation scoping over HTTP (real Postgres)',
  function () {
    this.timeout(120_000);

    const BOOTSTRAP_KEY = 'bootstrap-key';
    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let nodeA: FakeNode;
    let nodeB: FakeNode;
    let keyB: string;
    const asA = { 'X-Xenon-API-Key': BOOTSTRAP_KEY };
    let asB: Record<string, string>;

    const until = async (check: () => Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await check()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await check()).to.equal(true);
    };
    const row = (udid: string, host: string) =>
      db.device.findUnique({ where: { udid_host: { udid, host } } });

    before(async () => {
      testDb = createTestDb('org_scoping_http_test');
      db = testDb.db;
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
      const account = await db.serviceAccount.create({
        data: { organizationId: ORG_B, name: 'ci', role: 'org_admin', createdBy: 'test' },
      });
      keyB = (
        await new ApiKeyService(db).create({
          orgId: ORG_B,
          owner: { type: 'service_account', id: account.id },
          name: 'org b key',
          scopes: 'all',
        })
      ).key;
      asB = { 'X-Xenon-API-Key': keyB };

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: BOOTSTRAP_KEY,
        allowedOrigins: [],
        isMultiNode: true,
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      nodeA = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      nodeB = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await nodeA.connect({ name: 'mac-a', enrollmentToken: 'enroll-me' });
      await nodeB.connect({ name: 'mac-b', enrollmentToken: 'enroll-me' });
      // The same udid on both Nodes: a udid is unique only per host.
      nodeA.inventory([{ udid: 'pixel-a' }, { udid: 'shared' }]);
      nodeB.inventory([{ udid: 'pixel-b' }, { udid: 'shared' }]);
      await until(async () => (await db.device.count()) === 4);

      // Org B takes Node B; its devices follow on the Node's next inventory.
      await db.node.update({ where: { id: nodeB.nodeId }, data: { organizationId: ORG_B } });
      nodeB.inventory([{ udid: 'pixel-b' }, { udid: 'shared' }]);
      await until(async () => (await db.device.count({ where: { organizationId: ORG_B } })) === 2);
    });

    after(async () => {
      await nodeA?.crash();
      await nodeB?.crash();
      const settled = async () =>
        (await db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
        (await db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
      for (let i = 0; i < 50 && !(await settled()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      await db.deviceLease.deleteMany();
      await db.device.updateMany({ data: { lifecycleState: 'AVAILABLE' } });
    });

    it("lists only the organisation's own devices", async () => {
      const listed = async (headers: Record<string, string>) =>
        (await request(server).get('/xenon/api/v1/devices').set(headers).expect(200)).body
          .map((d: any) => `${d.udid}@${d.nodeName}`)
          .sort();
      expect(await listed(asB)).to.deep.equal(['pixel-b@mac-b', 'shared@mac-b']);
      expect(await listed(asA)).to.deep.equal(['pixel-a@mac-a', 'shared@mac-a']);
    });

    it("cannot block, unblock, quarantine or tag another organisation's device", async () => {
      // The v1 routes name a device by its id, so the shared udid is no question here.
      const devices = '/xenon/api/v1/devices';
      const pixelA = (await row('pixel-a', 'mac-a')).id;
      const sharedB = (await row('shared', 'mac-b')).id;
      await request(server).post(`${devices}/${pixelA}/block`).set(asB).send({}).expect(404);
      await request(server)
        .post(`${devices}/${pixelA}/quarantine`)
        .set(asB)
        .send({ reason: 'x' })
        .expect(404);
      await request(server).post(`${devices}/${pixelA}/unblock`).set(asB).send({}).expect(404);
      await request(server).post(`${devices}/${pixelA}/unquarantine`).set(asB).send({}).expect(404);
      await request(server)
        .put(`${devices}/${pixelA}/tags`)
        .set(asB)
        .send({ tags: ['x'] })
        .expect(404);
      await request(server).get(`${devices}/${pixelA}/tags`).set(asB).expect(404);
      expect(await row('pixel-a', 'mac-a')).to.include({ lifecycleState: 'AVAILABLE', tags: null });

      // Its own organisation can; and the shared udid blocks only the caller's device.
      await request(server).post(`${devices}/${pixelA}/block`).set(asA).send({}).expect(200);
      expect((await row('pixel-a', 'mac-a')).lifecycleState).to.equal('MAINTENANCE');
      await request(server).post(`${devices}/${sharedB}/block`).set(asB).send({}).expect(200);
      expect((await row('shared', 'mac-b')).lifecycleState).to.equal('MAINTENANCE');
      expect((await row('shared', 'mac-a')).lifecycleState).to.equal('AVAILABLE');
      await request(server).post(`${devices}/${sharedB}/unblock`).set(asB).send({}).expect(200);
      await request(server).post(`${devices}/${pixelA}/unblock`).set(asA).send({}).expect(200);
    });

    it("cannot reserve, see or release another organisation's device", async () => {
      const reservation = '/xenon/api/reservation';
      const body = { reservedBy: 'bob', duration: '1h' };
      await request(server).post(`${reservation}/pixel-a/reserve`).set(asB).send(body).expect(404);
      expect(await db.deviceLease.count()).to.equal(0);
      expect((await row('pixel-a', 'mac-a')).lifecycleState).to.equal('AVAILABLE');

      await request(server)
        .post(`${reservation}/pixel-a/reserve`)
        .set(asA)
        .send({ reservedBy: 'alice', duration: '1h' })
        .expect(200);
      const listB = await request(server).get(reservation).set(asB).expect(200);
      expect(listB.body.reservations).to.deep.equal([]);
      const listA = await request(server).get(reservation).set(asA).expect(200);
      expect(listA.body.reservations.map((r: any) => r.udid)).to.deep.equal(['pixel-a']);

      // Busy in org A is still "not found" to org B.
      await request(server).post(`${reservation}/pixel-a/reserve`).set(asB).send(body).expect(404);
      await request(server).post(`${reservation}/pixel-a/release`).set(asB).send({}).expect(404);
      expect((await row('pixel-a', 'mac-a')).lifecycleState).to.equal('RESERVED');

      // The shared udid reserves the caller's own device.
      await request(server).post(`${reservation}/shared/reserve`).set(asB).send(body).expect(200);
      expect((await row('shared', 'mac-b')).lifecycleState).to.equal('RESERVED');
      expect((await row('shared', 'mac-a')).lifecycleState).to.equal('AVAILABLE');
    });

    it("does not stream another organisation's device", async () => {
      const port = (server.address() as AddressInfo).port;
      const screen = (udid: string, key: string) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/xenon/api/v1/devices/${udid}/screen`, {
            headers: { 'X-Xenon-API-Key': key },
          });
          ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
          ws.on('open', () => {
            ws.close();
            resolve('open');
          });
          ws.on('error', () => resolve('error'));
        });
      expect(await screen('pixel-a', keyB)).to.equal('404');
      expect(await screen('pixel-a', BOOTSTRAP_KEY)).to.equal('open');
    });
  },
);
