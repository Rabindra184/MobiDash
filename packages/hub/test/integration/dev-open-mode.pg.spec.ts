/**
 * Open dev mode (no XENON_API_KEY, NODE_ENV not production) treats an anonymous caller as the
 * default organisation's admin only until a usable admin key or admin user exists; then it closes
 * for the life of the process (final review, critical 1).
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import type http from 'http';
import request from 'supertest';
import { io as clientIo } from 'socket.io-client';
import type { AddressInfo } from 'net';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { UserService } from '../../src/auth/UserService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { checkAuthStartup } from '../../src/auth/startup';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TTL_MS = 100;

(TEST_DATABASE_URL ? describe : describe.skip)('Open dev mode (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let server: http.Server | undefined;

  async function boot(): Promise<http.Server> {
    const s = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: null,
      apiKey: null,
      allowedOrigins: [],
      isMultiNode: false,
      devMode: true,
      openCheckTtlMs: TTL_MS,
    });
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return s;
  }

  const dashboard = (s: http.Server): Promise<string> =>
    new Promise((resolve) => {
      const port = (s.address() as AddressInfo).port;
      const c = clientIo(`http://127.0.0.1:${port}/dashboard`, {
        transports: ['websocket'],
        reconnection: false,
      });
      c.once('connect', () => {
        c.close();
        resolve('connected');
      });
      c.once('connect_error', (err) => {
        c.close();
        resolve(err.message);
      });
    });

  beforeEach(() => {
    testDb = createTestDb('dev_open_mode_test');
    db = testDb.db;
  });

  afterEach(async () => {
    if (server) {
      const s = server;
      server = undefined;
      const closed = new Promise((resolve) => s.close(resolve));
      s.closeAllConnections();
      await closed;
    }
    if (testDb) await testDb.drop();
  });

  it('is the bootstrap principal before any admin exists, 401 once an admin user exists', async () => {
    server = await boot();
    const me = await request(server).get('/xenon/api/v1/me').expect(200);
    expect(me.body.actor).to.deep.equal({ type: 'bootstrap', id: 'bootstrap' });
    expect(await dashboard(server)).to.equal('connected');

    // As `xenon-hub admin create-user --role org_admin` would, from another process.
    const users = new UserService(db);
    const u = await users.createUser({
      email: 'first-admin@example.com',
      password: 'correct horse battery staple',
    });
    await users.addMembership(u.id, DEFAULT_ORG_ID, 'org_admin');
    await sleep(TTL_MS + 50);

    await request(server).get('/xenon/api/v1/me').expect(401);
    await request(server).get('/xenon/api/v1/me').set('X-Xenon-API-Key', 'stale').expect(401);
    expect(await dashboard(server)).to.equal('UNAUTHORIZED');
  });

  it('closes once an admin API key exists, and stays closed after it is revoked', async () => {
    server = await boot();
    await request(server).get('/xenon/api/v1/me').expect(200);

    const users = new UserService(db);
    const u = await users.createUser({ email: 'key-owner@example.com' }); // no password
    await users.addMembership(u.id, DEFAULT_ORG_ID, 'org_admin');
    const keys = new ApiKeyService(db);
    const { key, record } = await keys.create({
      orgId: DEFAULT_ORG_ID,
      owner: { type: 'user', id: u.id },
      name: 'ci',
      scopes: 'all',
    });
    await sleep(TTL_MS + 50);
    await request(server).get('/xenon/api/v1/me').expect(401);
    await request(server).get('/xenon/api/v1/me').set('X-Xenon-API-Key', key).expect(200);

    await keys.revoke(DEFAULT_ORG_ID, record.id);
    await sleep(TTL_MS + 50);
    await request(server).get('/xenon/api/v1/me').expect(401);
  });

  it('starts closed when an admin already exists', async () => {
    const users = new UserService(db);
    await users.createUser({
      email: 'existing-admin@example.com',
      password: 'correct horse battery staple',
      platformAdmin: true,
    });
    server = await boot();
    await request(server).get('/xenon/api/v1/me').expect(401);
  });

  describe('an organisation run by SSO admins only', () => {
    const TENANT = '11111111-2222-3333-4444-555555555555';

    /** What Entra sign-in leaves behind: a passwordless user, their identity, an SSO membership. */
    async function ssoAdmin(opts: { enabled?: boolean; identityTenant?: string } = {}) {
      await db.ssoConfig.create({
        data: {
          organizationId: DEFAULT_ORG_ID,
          tenantId: TENANT,
          clientId: 'client',
          clientSecretEnc: 'sealed',
          roleMap: { 'Xenon.Admin': 'org_admin' },
          enabled: opts.enabled ?? true,
        },
      });
      const user = await db.user.create({
        data: { email: 'entra-admin@contoso.com', name: 'Entra Admin', status: 'active' },
      });
      await db.userIdentity.create({
        data: {
          userId: user.id,
          organizationId: DEFAULT_ORG_ID,
          tenantId: opts.identityTenant ?? TENANT,
          oid: 'oid-entra-admin',
        },
      });
      await db.membership.create({
        data: { userId: user.id, organizationId: DEFAULT_ORG_ID, role: 'org_admin', source: 'sso' },
      });
      return user;
    }

    it('a restart stays closed when the only admin signs in with Entra', async () => {
      await ssoAdmin();
      server = await boot();
      await request(server).get('/xenon/api/v1/me').expect(401);
      expect(await dashboard(server)).to.equal('UNAUTHORIZED');
    });

    it('production starts when the only admin signs in with Entra', async () => {
      await ssoAdmin();
      const users = new UserService(db);
      const keys = new ApiKeyService(db);
      const auth = await checkAuthStartup(
        { apiKey: null, devMode: false },
        () => keys.hasUsableAdminKey(),
        () => users.hasUsableAdminUser(),
      );
      expect(auth).to.deep.equal({});
    });

    it('an SSO admin counts only while SSO is on and their identity is of its tenant', async () => {
      const users = new UserService(db);
      const user = await ssoAdmin({ enabled: false });
      expect(await users.hasUsableAdminUser()).to.equal(false);
      await db.ssoConfig.update({
        where: { organizationId: DEFAULT_ORG_ID },
        data: { enabled: true },
      });
      expect(await users.hasUsableAdminUser()).to.equal(true);
      // An identity of another directory cannot sign in here.
      await db.userIdentity.updateMany({
        where: { userId: user.id },
        data: { tenantId: '99999999-8888-7777-6666-555555555555' },
      });
      expect(await users.hasUsableAdminUser()).to.equal(false);
      await db.userIdentity.updateMany({ where: { userId: user.id }, data: { tenantId: TENANT } });
      // Not an admin there, or disabled: not usable.
      await db.membership.updateMany({ where: { userId: user.id }, data: { role: 'engineer' } });
      expect(await users.hasUsableAdminUser()).to.equal(false);
      await db.membership.updateMany({ where: { userId: user.id }, data: { role: 'org_admin' } });
      await db.user.update({ where: { id: user.id }, data: { status: 'disabled' } });
      expect(await users.hasUsableAdminUser()).to.equal(false);
    });
  });
});
