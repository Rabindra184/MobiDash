/**
 * Email and password sign-in on the real Hub: cookies, CSRF, Origin checks on cookie upgrades,
 * the login rate limiter, session limits and revocation. A fake Node provides the devices.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 *
 * Every request comes from 127.0.0.1 and the Hub has one rate limiter, which blocks an IP after
 * 20 failed sign-ins: keep the suite's total failures under that (about 15 today), and use a fresh
 * email for each test that fails on purpose.
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { io as clientIo, type Socket as ClientSocket } from 'socket.io-client';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { UserService } from '../../src/auth/UserService';
import { UserSessionService } from '../../src/auth/UserSessionService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { sha256Hex } from '../../src/auth/secrets';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const BOOTSTRAP_KEY = 'sign-in-bootstrap-key';
const PASSWORD = 'correct horse battery staple';
const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Sign-in (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let users: UserService;
  let keys: ApiKeyService;
  let server: http.Server;
  let node: FakeNode;
  let port: number;
  let heartbeat: NodeJS.Timeout | undefined;
  const sockets: WebSocket[] = [];
  const ioClients: ClientSocket[] = [];
  let n = 0;

  /** A user with a password and `role` in the default organisation. */
  async function person(role: string | null = 'engineer', extra: { platformAdmin?: boolean } = {}) {
    n++;
    const u = await users.createUser({
      email: `person${n}@example.com`,
      name: `Person ${n}`,
      password: PASSWORD,
      ...extra,
    });
    if (role) await users.addMembership(u.id, DEFAULT_ORG_ID, role as any);
    return u;
  }

  const login = (email: string, password = PASSWORD) =>
    request(server).post('/xenon/api/v1/auth/login').send({ email, password });

  /** Signs in and returns the cookie pair (`xenon_session=...`) and the CSRF token. */
  async function signIn(email: string, password = PASSWORD) {
    const res = await login(email, password).expect(200);
    const setCookie: string = res.headers['set-cookie'][0];
    return { cookie: setCookie.split(';')[0], csrf: res.body.csrfToken as string, res };
  }

  const reserve = (udid: string) =>
    request(server).post(`/xenon/api/reservation/${udid}/reserve`).send({ duration: 60_000 });
  const release = (udid: string) =>
    request(server).post(`/xenon/api/reservation/${udid}/release`).send({});

  before(async () => {
    testDb = createTestDb('sign_in_test');
    db = testDb.db;
    users = new UserService(db);
    keys = new ApiKeyService(db);
    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: 'enroll-me',
      apiKey: BOOTSTRAP_KEY,
      allowedOrigins: ['https://dash.example'],
      isMultiNode: true,
      devMode: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
    heartbeat = setInterval(() => node.heartbeat(), 2_000);
    node.inventory([
      { udid: 'pixel', platform: 'android' },
      { udid: 'pixel-2', platform: 'android' },
    ]);
    for (let i = 0; i < 100 && (await db.device.count()) < 2; i++) await sleep(20);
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

  describe('login', () => {
    it('answers the user, organisations and CSRF token, and sets the session cookie', async () => {
      const u = await person('engineer');
      const res = await login(u.email).expect(200);
      expect(res.body.user).to.deep.equal({ id: u.id, email: u.email, name: u.name });
      expect(res.body.organizations).to.deep.equal([
        { id: DEFAULT_ORG_ID, name: 'Default', role: 'engineer' },
      ]);
      expect(res.body.csrfToken).to.match(/^[A-Za-z0-9_-]{43}$/);

      const cookies: string[] = res.headers['set-cookie'] as any;
      expect(cookies).to.have.length(1);
      const parts = cookies[0].split(';').map((s) => s.trim());
      expect(parts[0]).to.match(/^xenon_session=[A-Za-z0-9_-]{43}$/);
      expect(parts).to.include('HttpOnly');
      expect(parts).to.include('SameSite=Lax');
      // Path=/ so the cookie also reaches /socket.io (the /dashboard namespace) and /wd/hub.
      expect(parts).to.include('Path=/');
      expect(parts).to.not.include('Secure');

      const token = parts[0].slice('xenon_session='.length);
      const row = await db.userSession.findUnique({ where: { tokenHash: sha256Hex(token) } });
      expect(row.userId).to.equal(u.id);
      expect(row.organizationId).to.equal(DEFAULT_ORG_ID);
      expect(row.csrfToken).to.equal(res.body.csrfToken);
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).to.be.closeTo(7 * 24 * HOUR, 5_000);
      // The client address is stored hashed, never raw.
      expect(row.ipHash).to.match(/^[0-9a-f]{64}$/);
      expect(row.ipHash).to.not.include('127.0.0.1');
      expect((await db.user.findUnique({ where: { id: u.id } })).lastLoginAt).to.be.instanceOf(
        Date,
      );
    });

    it('marks the cookie Secure only over HTTPS; forwarded headers are ignored without proxy trust', async () => {
      const u = await person('viewer');
      const secure = async (headers: Record<string, string>) => {
        let req = login(u.email);
        for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
        const res = await req.expect(200);
        return (res.headers['set-cookie'] as any)[0].split(';').map((s: string) => s.trim());
      };
      // Plain HTTP on any host: no Secure (a LAN Hub without TLS can still sign people in).
      expect(await secure({ Host: `127.0.0.1:${port}` })).to.not.include('Secure');
      expect(await secure({ Host: '192.168.1.5:4723' })).to.not.include('Secure');
      expect(await secure({ Host: 'hub.example.com' })).to.not.include('Secure');
      // XENON_TRUST_PROXY is off here, so X-Forwarded-Proto is not believed.
      expect(
        await secure({ Host: 'hub.example.com', 'X-Forwarded-Proto': 'https' }),
      ).to.not.include('Secure');
    });

    it('answers the same for an unknown email, a wrong password, a disabled user and no password', async () => {
      const wrong = await person('engineer');
      const disabled = await person('engineer');
      await users.setStatus(disabled.id, 'disabled');
      n++;
      const noPassword = await users.createUser({ email: `nopass${n}@example.com` });
      await users.addMembership(noPassword.id, DEFAULT_ORG_ID, 'engineer');

      const answers = [
        await login('nobody-at-all@example.com'),
        await login(wrong.email, 'not the password at all'),
        await login(disabled.email),
        await login(noPassword.email, 'anything long enough'),
      ];
      for (const res of answers) {
        expect(res.status).to.equal(401);
        expect(res.body).to.deep.equal({ error: 'Invalid email or password' });
        expect(res.headers['set-cookie']).to.equal(undefined);
      }
    });

    it('answers 429 with Retry-After on the sixth wrong attempt', async () => {
      const u = await person('engineer');
      for (let i = 0; i < 5; i++) await login(u.email, 'wrong password!!').expect(401);
      const res = await login(u.email, PASSWORD).expect(429);
      expect(Number(res.headers['retry-after'])).to.be.at.least(1);
      // Another user from the same address is not blocked by it.
      const other = await person('engineer');
      await login(other.email).expect(200);
    });

    it('lets no more than five wrong attempts through when they arrive at once', async () => {
      const u = await person('engineer');
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => login(u.email, 'wrong password!!')),
      );
      const statuses = answers.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 401)).to.have.length.at.most(5);
      expect(statuses.filter((s) => s === 429)).to.have.length.at.least(3);
      expect(statuses.every((s) => s === 401 || s === 429)).to.equal(true);
    });

    it('refuses a body without strings for email and password with 400', async () => {
      await request(server).post('/xenon/api/v1/auth/login').send({ email: 'x' }).expect(400);
      await request(server)
        .post('/xenon/api/v1/auth/login')
        .send({ email: ['a'], password: 'x' })
        .expect(400);
    });

    it("selects the user's first organisation by name and lists them all", async () => {
      await db.organization.create({ data: { id: 'org_zeta', name: 'Zeta', slug: 'zeta' } });
      await db.organization.create({ data: { id: 'org_alpha', name: 'Alpha', slug: 'alpha' } });
      const u = await person(null);
      await users.addMembership(u.id, 'org_zeta', 'org_admin');
      await users.addMembership(u.id, 'org_alpha', 'viewer');
      const { res } = await signIn(u.email);
      expect(res.body.organizations).to.deep.equal([
        { id: 'org_alpha', name: 'Alpha', role: 'viewer' },
        { id: 'org_zeta', name: 'Zeta', role: 'org_admin' },
      ]);
      const row = await db.userSession.findFirst({ where: { userId: u.id } });
      expect(row.organizationId).to.equal('org_alpha');
    });

    it('gives a platform admin without memberships the default organisation as org admin', async () => {
      const u = await person(null, { platformAdmin: true });
      const { cookie, res } = await signIn(u.email);
      expect(res.body.organizations).to.deep.equal([
        { id: DEFAULT_ORG_ID, name: 'Default', role: 'org_admin' },
      ]);
      // Platform admins pass the legacy guard (to a 404: no legacy route is left).
      await request(server).get('/xenon/api/nodes').set('Cookie', cookie).expect(404);
    });
  });

  describe('cookie requests', () => {
    it('authenticates reads with the cookie alone', async () => {
      const u = await person('viewer');
      const { cookie } = await signIn(u.email);
      await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(200);
    });

    it('needs X-Xenon-CSRF on a cookie POST; with it the request passes', async () => {
      const u = await person('engineer');
      const { cookie, csrf } = await signIn(u.email);
      const refused = await reserve('pixel').set('Cookie', cookie).expect(403);
      expect(refused.body.error).to.match(/CSRF/);
      await reserve('pixel').set('Cookie', cookie).set('X-Xenon-CSRF', 'wrong').expect(403);
      await reserve('pixel').set('Cookie', cookie).set('X-Xenon-CSRF', csrf).expect(200);
      await release('pixel').set('Cookie', cookie).set('X-Xenon-CSRF', csrf).expect(200);
    });

    it('does not ask an API-key POST for a CSRF token', async () => {
      const u = await person('engineer');
      const { key } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: u.id },
        name: 'mine',
        scopes: 'all',
      });
      await reserve('pixel').set('X-Xenon-API-Key', key).expect(200);
      await release('pixel').set('X-Xenon-API-Key', key).expect(200);
    });

    it('resolves through a valid API key when the cookie beside it is stale', async () => {
      const u = await person('engineer');
      const { key } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: u.id },
        name: 'mine',
        scopes: 'all',
      });
      const stale = 'xenon_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      await request(server).get('/xenon/api/v1/devices').set('Cookie', stale).expect(401);
      await request(server)
        .get('/xenon/api/v1/devices')
        .set('Cookie', stale)
        .set('X-Xenon-API-Key', key)
        .expect(200);
      // It is a key request now, so it needs no CSRF token.
      await reserve('pixel').set('Cookie', stale).set('X-Xenon-API-Key', key).expect(200);
      await release('pixel').set('X-Xenon-API-Key', key).expect(200);
    });

    it('applies a role change at once and drops a removed or disabled member', async () => {
      const u = await person('engineer');
      const { cookie, csrf } = await signIn(u.email);
      await db.membership.update({
        where: { userId_organizationId: { userId: u.id, organizationId: DEFAULT_ORG_ID } },
        data: { role: 'viewer' },
      });
      const res = await reserve('pixel').set('Cookie', cookie).set('X-Xenon-CSRF', csrf);
      expect(res.status).to.equal(403);
      expect(res.body.permission).to.equal('reservations:own');

      await db.membership.delete({
        where: { userId_organizationId: { userId: u.id, organizationId: DEFAULT_ORG_ID } },
      });
      await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(401);

      const v = await person('viewer');
      const second = await signIn(v.email);
      await db.user.update({ where: { id: v.id }, data: { status: 'disabled' } });
      await request(server).get('/xenon/api/v1/devices').set('Cookie', second.cookie).expect(401);
    });

    it('answers 401 once a session has been idle for more than 12 hours', async () => {
      const u = await person('viewer');
      const { cookie } = await signIn(u.email);
      const token = cookie.slice('xenon_session='.length);
      await db.userSession.update({
        where: { tokenHash: sha256Hex(token) },
        data: { lastSeenAt: new Date(Date.now() - 12 * HOUR - 60_000) },
      });
      await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(401);
    });

    it('answers 401 past the absolute expiry', async () => {
      const u = await person('viewer');
      const { cookie } = await signIn(u.email);
      const token = cookie.slice('xenon_session='.length);
      await db.userSession.update({
        where: { tokenHash: sha256Hex(token) },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(401);
    });
  });

  describe('logout and password change', () => {
    it('logout needs the CSRF token, expires the cookie and ends the session', async () => {
      const u = await person('viewer');
      const { cookie, csrf } = await signIn(u.email);
      await request(server).post('/xenon/api/v1/auth/logout').set('Cookie', cookie).expect(403);
      const res = await request(server)
        .post('/xenon/api/v1/auth/logout')
        .set('Cookie', cookie)
        .set('X-Xenon-CSRF', csrf)
        .expect(204);
      const cleared: string = (res.headers['set-cookie'] as any)[0];
      expect(cleared).to.match(/^xenon_session=;/);
      expect(cleared).to.match(/Path=\/(;|$)/);
      expect(cleared).to.match(/Expires=Thu, 01 Jan 1970/);
      await request(server).get('/xenon/api/v1/devices').set('Cookie', cookie).expect(401);
    });

    it('changing the password revokes the other sessions and keeps the current one', async () => {
      const u = await person('engineer');
      const current = await signIn(u.email);
      const other = await signIn(u.email);
      const next = 'a brand new passphrase here';

      const wrong = await request(server)
        .post('/xenon/api/v1/auth/password')
        .set('Cookie', current.cookie)
        .set('X-Xenon-CSRF', current.csrf)
        .send({ current: 'not my password!!', next });
      expect(wrong.status).to.equal(403);
      const weak = await request(server)
        .post('/xenon/api/v1/auth/password')
        .set('Cookie', current.cookie)
        .set('X-Xenon-CSRF', current.csrf)
        .send({ current: PASSWORD, next: 'short' });
      expect(weak.status).to.equal(400);
      await request(server)
        .post('/xenon/api/v1/auth/password')
        .set('Cookie', current.cookie)
        .send({ current: PASSWORD, next })
        .expect(403);

      await request(server)
        .post('/xenon/api/v1/auth/password')
        .set('Cookie', current.cookie)
        .set('X-Xenon-CSRF', current.csrf)
        .send({ current: PASSWORD, next })
        .expect(204);
      await request(server).get('/xenon/api/v1/devices').set('Cookie', other.cookie).expect(401);
      await request(server).get('/xenon/api/v1/devices').set('Cookie', current.cookie).expect(200);
      await login(u.email, next).expect(200);
    });
  });

  describe('cookie upgrades and Origin', () => {
    const open = (headers: Record<string, string>, udid = 'pixel') =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/xenon/api/v1/devices/${udid}/screen`, {
          headers,
        });
        sockets.push(ws);
        ws.once('open', () => resolve(101));
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => resolve(-1));
      });

    it('refuses a cookie stream viewer from a foreign or missing Origin', async () => {
      const u = await person('viewer');
      const { cookie } = await signIn(u.email);
      expect(await open({ Cookie: cookie, Origin: 'https://evil.example' })).to.equal(403);
      expect(await open({ Cookie: cookie })).to.equal(403);
    });

    it("admits a cookie stream viewer from the Hub's own origin or an allowed one", async () => {
      const u = await person('viewer');
      const { cookie } = await signIn(u.email);
      expect(await open({ Cookie: cookie, Origin: `http://127.0.0.1:${port}` })).to.equal(101);
      expect(await open({ Cookie: cookie, Origin: 'https://dash.example' })).to.equal(101);
    });

    it('does not check the Origin of a key-authenticated viewer', async () => {
      expect(
        await open({ 'X-Xenon-API-Key': BOOTSTRAP_KEY, Origin: 'https://evil.example' }),
      ).to.equal(101);
    });

    it('refuses a cookie /dashboard Socket.io connection from a foreign Origin', async () => {
      const u = await person('viewer');
      // The Cookie header sent is the pair from the login response's Set-Cookie, as a browser
      // would send it: Path=/ covers /socket.io.
      const { cookie, res } = await signIn(u.email);
      expect((res.headers['set-cookie'] as any)[0]).to.match(/Path=\/(;|$)/);
      const connect = (origin: string) =>
        new Promise<string>((resolve) => {
          const c = clientIo(`http://127.0.0.1:${port}/dashboard`, {
            transports: ['websocket'],
            reconnection: false,
            extraHeaders: { Cookie: cookie, Origin: origin },
          });
          ioClients.push(c);
          c.on('connect', () => resolve('connected'));
          c.on('connect_error', (err) => resolve(err.message));
        });
      expect(await connect('https://evil.example')).to.equal('FORBIDDEN_ORIGIN');
      expect(await connect(`http://127.0.0.1:${port}`)).to.equal('connected');
    });
  });

  describe('an explicit credential wins over the session cookie (one precedence rule)', () => {
    /** A signed-in engineer (the cookie) and a different user's key, so we can tell who acted. */
    async function cookieAndOtherKey() {
      const cookieUser = await person('engineer');
      const keyUser = await person('viewer');
      const { cookie, csrf } = await signIn(cookieUser.email);
      const { key } = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: keyUser.id },
        name: 'other',
        scopes: 'all',
      });
      return { cookieUser, keyUser, cookie, csrf, key };
    }
    const BAD_KEY = 'xk_bad00000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    it('REST: cookie + valid key acts as the key; cookie + invalid key is 401', async () => {
      const { keyUser, cookie, key } = await cookieAndOtherKey();
      const me = await request(server)
        .get('/xenon/api/v1/me')
        .set('Cookie', cookie)
        .set('X-Xenon-API-Key', key)
        .expect(200);
      expect(me.body.actor).to.deep.equal({ type: 'user', id: keyUser.id });
      expect(me.body.csrfToken).to.equal(undefined);
      const bearer = await request(server)
        .get('/xenon/api/v1/me')
        .set('Cookie', cookie)
        .set('Authorization', `Bearer ${key}`)
        .expect(200);
      expect(bearer.body.actor.id).to.equal(keyUser.id);
      for (const header of [
        { 'X-Xenon-API-Key': BAD_KEY },
        { Authorization: `Bearer ${BAD_KEY}` },
        { Authorization: `Basic ${Buffer.from(`x:${BAD_KEY}`).toString('base64')}` },
      ]) {
        await request(server).get('/xenon/api/v1/me').set('Cookie', cookie).set(header).expect(401);
      }
    });

    it('a malformed explicit credential beside a valid cookie is 401, not the cookie', async () => {
      const { cookie } = await cookieAndOtherKey();
      const basic = (raw: string) => `Basic ${Buffer.from(raw).toString('base64')}`;
      for (const [name, value] of [
        ['x-xenon-api-key', ''],
        ['authorization', 'Bearer a b'],
        ['authorization', 'Bearer '],
        ['authorization', basic('xenon:')],
        ['authorization', basic('nocolon')],
        ['authorization', 'Digest username="x"'],
      ]) {
        await request(server)
          .get('/xenon/api/v1/me')
          .set('Cookie', cookie)
          .set(name, value)
          .expect(401);
        await request(server)
          .get('/wd/hub/status')
          .set('Cookie', cookie)
          .set(name, value)
          .expect(401);
      }
      await request(server).get('/xenon/api/v1/me').set('Cookie', cookie).expect(200);
    });

    it('CSRF: needed when the cookie authenticates, not when a key beside it does', async () => {
      const { cookie, csrf, key } = await cookieAndOtherKey();
      const mint = () =>
        request(server)
          .post('/xenon/api/v1/api-keys')
          .send({ name: 'k', scopes: ['devices:read'] });
      await mint().set('Cookie', cookie).expect(403);
      await mint().set('Cookie', cookie).set('X-Xenon-CSRF', csrf).expect(201);
      // The key's owner is a viewer: keys:manage_own is missing, a 403 that is not CSRF.
      const asKey = await mint().set('Cookie', cookie).set('X-Xenon-API-Key', key).expect(403);
      expect(asKey.body).to.deep.equal({ error: 'Forbidden', permission: 'keys:manage_own' });
      // A key that may act: the engineer's own key with the engineer's cookie, no CSRF token.
      const engineer = await person('engineer');
      const own = await keys.create({
        orgId: DEFAULT_ORG_ID,
        owner: { type: 'user', id: engineer.id },
        name: 'own',
        scopes: 'all',
      });
      await mint().set('Cookie', cookie).set('X-Xenon-API-Key', own.key).expect(201);
    });

    it('/wd/hub: cookie + valid key acts as the key; cookie + invalid key is 401', async () => {
      const { cookie, key } = await cookieAndOtherKey();
      await request(server)
        .get('/wd/hub/status')
        .set('Cookie', cookie)
        .set('X-Xenon-API-Key', key)
        .expect(200);
      await request(server)
        .get('/wd/hub/status')
        .set('Cookie', cookie)
        .set('X-Xenon-API-Key', BAD_KEY)
        .expect(401);
      const basic = `Basic ${Buffer.from(`xenon:${BAD_KEY}`).toString('base64')}`;
      await request(server)
        .get('/wd/hub/status')
        .set('Cookie', cookie)
        .set('Authorization', basic)
        .expect(401);
      // As the viewer's key, a new session is refused for permission, not for CSRF.
      const asKey = await request(server)
        .post('/wd/hub/session')
        .set('Cookie', cookie)
        .set('X-Xenon-API-Key', key)
        .send({ capabilities: {} })
        .expect(403);
      expect(asKey.body.value.message).to.match(/sessions:create/);
    });

    it('stream viewer: an invalid key beside a cookie is 401, never the cookie', async () => {
      const { cookie, key } = await cookieAndOtherKey();
      const open = (url: string, headers: Record<string, string>) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(url, { headers });
          sockets.push(ws);
          ws.once('open', () => resolve(101));
          ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
          ws.once('error', () => resolve(-1));
        });
      const screen = `ws://127.0.0.1:${port}/xenon/api/v1/devices/pixel/screen`;
      const own = { Cookie: cookie, Origin: `http://127.0.0.1:${port}` };
      expect(await open(screen, own)).to.equal(101);
      expect(await open(screen, { ...own, 'X-Xenon-API-Key': BAD_KEY })).to.equal(401);
      // A stream token is an explicit credential too: a bad one is 401, never the cookie.
      expect(await open(`${screen}?token=xst1.bogus.bogus`, own)).to.equal(401);
      // `?apiKey=` is no credential at all any more: the cookie authenticates.
      expect(await open(`${screen}?apiKey=${BAD_KEY}`, own)).to.equal(101);
      // A valid key wins, so the foreign Origin is not checked (key-authenticated).
      expect(
        await open(screen, {
          Cookie: cookie,
          Origin: 'https://evil.example',
          'X-Xenon-API-Key': key,
        }),
      ).to.equal(101);
    });

    it('Socket.io: a key header or auth.key beside a cookie acts as the key; a bad one fails', async () => {
      const { cookie, key } = await cookieAndOtherKey();
      const connect = (headers: Record<string, string>, auth: Record<string, string> = {}) =>
        new Promise<string>((resolve) => {
          const c = clientIo(`http://127.0.0.1:${port}/dashboard`, {
            transports: ['websocket'],
            reconnection: false,
            extraHeaders: { Cookie: cookie, Origin: `http://127.0.0.1:${port}`, ...headers },
            auth,
          });
          ioClients.push(c);
          c.on('connect', () => resolve('connected'));
          c.on('connect_error', (err) => resolve(err.message));
        });
      expect(await connect({})).to.equal('connected');
      expect(await connect({ 'X-Xenon-API-Key': BAD_KEY })).to.equal('UNAUTHORIZED');
      expect(await connect({}, { key: BAD_KEY })).to.equal('UNAUTHORIZED');
      // A valid key: the foreign Origin no longer matters, proving the key (not the cookie) won.
      expect(await connect({ 'X-Xenon-API-Key': key, Origin: 'https://evil.example' })).to.equal(
        'connected',
      );
      expect(await connect({ Origin: 'https://evil.example' }, { key })).to.equal('connected');
    });
  });

  it('refuses a cookie POST to /wd/hub without X-Xenon-CSRF with a WebDriver error', async () => {
    const u = await person('engineer');
    const { cookie } = await signIn(u.email);
    // The router parses any content type as JSON, so a same-site text/plain form POST would
    // otherwise reach it; the CSRF check is what stops it.
    const res = await request(server)
      .post('/wd/hub/session')
      .set('Cookie', cookie)
      .set('Content-Type', 'text/plain')
      .send('{"capabilities":{}}')
      .expect(403);
    const body = JSON.parse(res.text);
    expect(body.value.error).to.equal('unknown error');
    expect(body.value.message).to.match(/CSRF/);
    await request(server).get('/wd/hub/status').set('Cookie', cookie).expect(200);
  });

  it("shares one reservation between a user's cookie session and that user's API key", async () => {
    const u = await person('engineer');
    const { key } = await keys.create({
      orgId: DEFAULT_ORG_ID,
      owner: { type: 'user', id: u.id },
      name: 'ci',
      scopes: 'all',
    });
    const { cookie, csrf } = await signIn(u.email);
    await reserve('pixel-2').set('Cookie', cookie).set('X-Xenon-CSRF', csrf).expect(200);

    const res = await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', key)
      .send({ capabilities: { platformName: 'Android', 'appium:udid': 'pixel-2' }, waitMs: 5_000 })
      .expect(201);
    expect(res.body.status).to.equal('ALLOCATED');
    expect(res.body.device.udid).to.equal('pixel-2');

    await request(server)
      .delete(`/xenon/api/v1/sessions/${res.body.sessionId}`)
      .set('X-Xenon-API-Key', key)
      .expect(204);
    await release('pixel-2').set('Cookie', cookie).set('X-Xenon-CSRF', csrf).expect(200);
  });

  describe('UserSessionService with an injected clock', () => {
    let now: number;
    let svc: UserSessionService;
    let userId: string;

    before(async () => {
      userId = (await person('engineer')).id;
    });
    beforeEach(() => {
      now = Date.now();
      svc = new UserSessionService(db, { now: () => new Date(now) });
    });

    it('verifies a fresh session to a cookie principal carrying its session id', async () => {
      const { token } = await svc.create(userId, DEFAULT_ORG_ID, { ip: '10.1.2.3' });
      const p = await svc.verify(token);
      expect(p).to.deep.include({
        orgId: DEFAULT_ORG_ID,
        role: 'engineer',
        platformAdmin: false,
        scopes: 'all',
        via: 'cookie',
      });
      expect(p!.actor).to.deep.equal({ type: 'user', id: userId });
      expect(p!.sessionId).to.be.a('string');
      expect(await svc.verify('nonsense')).to.equal(null);
      expect(await svc.verify('')).to.equal(null);
    });

    it('refuses a session idle for more than 12 hours', async () => {
      const { token } = await svc.create(userId, DEFAULT_ORG_ID, {});
      now += 12 * HOUR + 1;
      expect(await svc.verify(token)).to.equal(null);
    });

    it('slides the idle window on use, but never past 7 days', async () => {
      const { token, expiresAt } = await svc.create(userId, DEFAULT_ORG_ID, {});
      expect(expiresAt.getTime()).to.equal(now + 7 * 24 * HOUR);
      const created = now;
      while (now + 11 * HOUR < created + 7 * 24 * HOUR) {
        now += 11 * HOUR;
        expect(await svc.verify(token), `at ${(now - created) / HOUR} h`).to.not.equal(null);
      }
      now = created + 7 * 24 * HOUR;
      expect(await svc.verify(token)).to.equal(null);
    });

    it('a background re-check (touch: false) does not slide the idle window', async () => {
      const { token } = await svc.create(userId, DEFAULT_ORG_ID, {});
      for (let i = 0; i < 6; i++) {
        now += 2 * HOUR;
        expect(await svc.verify(token, { touch: false }), `at ${(i + 1) * 2} h`).to.not.equal(null);
      }
      now += 1 * HOUR; // 13 h after the last real use
      expect(await svc.verify(token, { touch: false })).to.equal(null);
    });

    it('revokes one session, or all of a user’s sessions but one', async () => {
      const a = await svc.create(userId, DEFAULT_ORG_ID, {});
      const b = await svc.create(userId, DEFAULT_ORG_ID, {});
      const c = await svc.create(userId, DEFAULT_ORG_ID, {});
      const pa = await svc.verify(a.token);
      await svc.revoke(pa!.sessionId!);
      expect(await svc.verify(a.token)).to.equal(null);
      const pb = await svc.verify(b.token);
      await svc.revokeAllForUser(userId, pb!.sessionId);
      expect(await svc.verify(b.token)).to.not.equal(null);
      expect(await svc.verify(c.token)).to.equal(null);
      await svc.revokeAllForUser(userId);
      expect(await svc.verify(b.token)).to.equal(null);
    });

    it('switches the selected organisation only to one the user belongs to', async () => {
      await db.organization.create({ data: { id: 'org_sel', name: 'Sel', slug: 'sel' } });
      await db.organization.create({ data: { id: 'org_no', name: 'No', slug: 'no' } });
      await users.addMembership(userId, 'org_sel', 'viewer');
      const s = await svc.create(userId, DEFAULT_ORG_ID, {});
      const p = await svc.verify(s.token);
      await svc.selectOrganization(p!.sessionId!, 'org_sel');
      expect(await svc.verify(s.token)).to.deep.include({ orgId: 'org_sel', role: 'viewer' });
      let err: Error | undefined;
      await svc.selectOrganization(p!.sessionId!, 'org_no').catch((e: Error) => (err = e));
      expect(err?.message).to.match(/not a member/);
    });
  });
});
