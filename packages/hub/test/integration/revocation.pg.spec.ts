/**
 * Revoking a user closes what they already have open: stream viewers and /dashboard sockets.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { io as clientIo, type Socket as ClientSocket } from 'socket.io-client';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import type { UserService } from '../../src/auth/UserService';
import { UserService as Users } from '../../src/auth/UserService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const BOOTSTRAP_KEY = 'revocation-bootstrap-key';
const PASSWORD = 'correct horse battery staple';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Conn {
  /** Resolves when the connection closes, with the WebSocket close code or 'disconnected'. */
  closed: Promise<number | string>;
  isOpen: () => boolean;
}

(TEST_DATABASE_URL ? describe : describe.skip)('Revocation (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let users: UserService; // the Hub's own, wired to revoke live connections
  let keys: ApiKeyService;
  let server: http.Server;
  let node: FakeNode;
  let port: number;
  let heartbeat: NodeJS.Timeout | undefined;
  const sockets: WebSocket[] = [];
  const ioClients: ClientSocket[] = [];
  let n = 0;

  async function person(role = 'engineer') {
    n++;
    const u = await new Users(db).createUser({
      email: `revoked${n}@example.com`,
      password: PASSWORD,
    });
    await users.addMembership(u.id, DEFAULT_ORG_ID, role as any);
    return u;
  }

  async function signIn(email: string) {
    const res = await request(server)
      .post('/xenon/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'][0] as string).split(';')[0];
    return { cookie, csrf: res.body.csrfToken as string };
  }

  const origin = () => `http://127.0.0.1:${port}`;

  const stream = (headers: Record<string, string>): Promise<Conn> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/xenon/api/v1/devices/pixel/screen`, {
        headers: { Origin: origin(), ...headers },
      });
      sockets.push(ws);
      const closed = new Promise<number | string>((res) => ws.once('close', (code) => res(code)));
      ws.once('open', () => resolve({ closed, isOpen: () => ws.readyState === WebSocket.OPEN }));
      ws.once('error', reject);
    });

  const dashboard = (headers: Record<string, string>): Promise<Conn> =>
    new Promise((resolve, reject) => {
      const c = clientIo(`http://127.0.0.1:${port}/dashboard`, {
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { Origin: origin(), ...headers },
      });
      ioClients.push(c);
      const closed = new Promise<number | string>((res) =>
        c.once('disconnect', () => res('disconnected')),
      );
      c.once('connect', () => resolve({ closed, isOpen: () => c.connected }));
      c.once('connect_error', reject);
    });

  const within = async (p: Promise<unknown>, ms: number) =>
    Promise.race([p.then(() => true), sleep(ms).then(() => false)]);

  before(async () => {
    testDb = createTestDb('revocation_test');
    db = testDb.db;
    keys = new ApiKeyService(db);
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
    users = (server as any).userService;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
    heartbeat = setInterval(() => node.heartbeat(), 2_000);
    node.inventory([{ udid: 'pixel', platform: 'android' }]);
    for (let i = 0; i < 100 && (await db.device.count()) < 1; i++) await sleep(20);
  });

  after(async () => {
    if (heartbeat) clearInterval(heartbeat);
    for (const s of sockets.splice(0)) s.terminate();
    for (const c of ioClients.splice(0)) c.close();
    await node?.crash();
    if (server) {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    if (testDb) await testDb.drop();
  });

  afterEach(() => {
    for (const s of sockets.splice(0)) s.terminate();
    for (const c of ioClients.splice(0)) c.close();
  });

  it('removing a membership closes the stream and dashboard sockets and refuses the cookie', async () => {
    const u = await person('engineer');
    const bystander = await person('engineer');
    const { cookie } = await signIn(u.email);
    const other = await signIn(bystander.email);
    const ws = await stream({ Cookie: cookie });
    const dash = await dashboard({ Cookie: cookie });
    const otherWs = await stream({ Cookie: other.cookie });

    await users.removeMembership(DEFAULT_ORG_ID, u.id);

    expect(await within(ws.closed, 1_000), 'stream viewer closed').to.equal(true);
    expect(await ws.closed).to.equal(4401);
    expect(await within(dash.closed, 1_000), 'dashboard socket closed').to.equal(true);
    await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(401);
    expect(otherWs.isOpen(), "someone else's viewer stays open").to.equal(true);
  });

  it('a password change closes the other cookie sessions but keeps the current one and API-key streams', async () => {
    const u = await person('engineer');
    const current = await signIn(u.email);
    const other = await signIn(u.email);
    const { key } = await keys.create({
      orgId: DEFAULT_ORG_ID,
      owner: { type: 'user', id: u.id },
      name: 'ci',
      scopes: 'all',
    });
    const currentWs = await stream({ Cookie: current.cookie });
    const currentDash = await dashboard({ Cookie: current.cookie });
    const otherWs = await stream({ Cookie: other.cookie });
    const otherDash = await dashboard({ Cookie: other.cookie });
    const keyWs = await stream({ 'X-Xenon-API-Key': key });
    const keyDash = await dashboard({ 'X-Xenon-API-Key': key });

    await request(server)
      .post('/xenon/api/v1/auth/password')
      .set('Cookie', current.cookie)
      .set('X-Xenon-CSRF', current.csrf)
      .send({ current: PASSWORD, next: 'a brand new passphrase here' })
      .expect(204);

    expect(await within(otherWs.closed, 1_000), 'other session stream closed').to.equal(true);
    expect(await within(otherDash.closed, 1_000), 'other session dashboard closed').to.equal(true);
    // Past one periodic re-check (2 s): the re-checks must not end the current session's sockets.
    await sleep(2_500);
    expect(currentWs.isOpen(), 'current session stream').to.equal(true);
    expect(currentDash.isOpen(), 'current session dashboard').to.equal(true);
    expect(keyWs.isOpen(), 'API-key stream').to.equal(true);
    expect(keyDash.isOpen(), 'API-key dashboard').to.equal(true);
  });

  describe('/dashboard sockets are re-checked (final review, important 1)', () => {
    it('revoking a key through the API closes its dashboard socket', async () => {
      const u = await person('engineer');
      const { key, record } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: u.id },
        name: 'ci',
        scopes: 'all',
      });
      const dash = await dashboard({ 'X-Xenon-API-Key': key });
      const bystander = await dashboard({ 'X-Xenon-API-Key': BOOTSTRAP_KEY });
      await request(server)
        .delete(`/xenon/api/v1/api-keys/${record.id}`)
        .set('X-Xenon-API-Key', key)
        .expect(204);
      expect(await within(dash.closed, 3_000), 'revoked key socket closed').to.equal(true);
      expect(bystander.isOpen(), 'bootstrap socket stays').to.equal(true);
    });

    it('a key revoked outside the Hub process (CLI) closes its socket within ~3 s', async () => {
      const u = await person('engineer');
      const { key, record } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: u.id },
        name: 'ci',
        scopes: 'all',
      });
      const dash = await dashboard({ 'X-Xenon-API-Key': key });
      await keys.revoke(DEFAULT_ORG_ID, record.id); // not the Hub's instance: no hook
      expect(await within(dash.closed, 3_000), 'socket closed by re-check').to.equal(true);
    });

    it("logging out closes that session's dashboard socket, not another session's", async () => {
      const u = await person('engineer');
      const a = await signIn(u.email);
      const b = await signIn(u.email);
      const dashA = await dashboard({ Cookie: a.cookie });
      const dashB = await dashboard({ Cookie: b.cookie });
      await request(server)
        .post('/xenon/api/v1/auth/logout')
        .set('Cookie', a.cookie)
        .set('X-Xenon-CSRF', a.csrf)
        .expect(204);
      expect(await within(dashA.closed, 3_000), 'logged-out socket closed').to.equal(true);
      expect(dashB.isOpen(), 'other session socket stays').to.equal(true);
    });

    it("disabling a service account closes its key's dashboard socket within ~3 s", async () => {
      const sa = await users.createServiceAccount(DEFAULT_ORG_ID, `bot${++n}`, 'engineer', 'x');
      const { key } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'service_account', id: sa.id },
        name: 'bot',
        scopes: 'all',
      });
      const dash = await dashboard({ 'X-Xenon-API-Key': key });
      await users.updateServiceAccount(DEFAULT_ORG_ID, sa.id, { disabled: true });
      expect(await within(dash.closed, 3_000), 'service account socket closed').to.equal(true);
    });
  });

  it('disabling the user closes cookie and API-key connections alike', async () => {
    const u = await person('engineer');
    const { cookie } = await signIn(u.email);
    const { key } = await keys.create({
      orgId: DEFAULT_ORG_ID,
      owner: { type: 'user', id: u.id },
      name: 'ci',
      scopes: 'all',
    });
    const cookieWs = await stream({ Cookie: cookie });
    const keyWs = await stream({ 'X-Xenon-API-Key': key });
    const keyDash = await dashboard({ 'X-Xenon-API-Key': key });

    await users.setStatus(u.id, 'disabled');

    expect(await within(cookieWs.closed, 1_000), 'cookie stream closed').to.equal(true);
    expect(await within(keyWs.closed, 1_000), 'key stream closed').to.equal(true);
    expect(await within(keyDash.closed, 1_000), 'key dashboard closed').to.equal(true);
  });
});
