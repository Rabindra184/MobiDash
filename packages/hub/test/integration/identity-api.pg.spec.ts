/**
 * The identity management API on the real Hub (`/xenon/api/v1`): who am I, organisation switch,
 * API keys, members, service accounts and organisations; the last-admin guards, including two
 * concurrent demotions. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import http from 'http';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { ALL_PERMISSIONS, DEFAULT_ORG_ID, ROLE_PERMISSIONS } from '../../src/auth/principal';
import { LastAdminError, PLATFORM_ADMIN_LOCK_KEY, UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const PUBLIC_URL = 'https://hub.example';
const PASSWORD = 'correct horse battery staple';
const V1 = '/xenon/api/v1';
const ORG_ADMIN_NEEDED = 'organization needs at least one org admin';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Identity management API (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let fixtures: UserService;
    let keys: ApiKeyService;
    let server: http.Server;
    let n = 0;

    const email = (label: string) => `${label}${++n}@example.com`;

    /** A fresh organisation, so a test controls exactly who administers it. */
    async function newOrg(label = 'org') {
      const id = `${label}_${++n}`;
      return db.organization.create({ data: { id, name: `Org ${id}`, slug: id } });
    }

    async function person(
      orgId: string | null,
      role: 'org_admin' | 'engineer' | 'viewer' = 'engineer',
      opts: { platformAdmin?: boolean } = {},
    ) {
      const u = await fixtures.createUser({
        email: email('person'),
        password: PASSWORD,
        platformAdmin: opts.platformAdmin,
      });
      if (orgId) await fixtures.addMembership(u.id, orgId, role);
      return u;
    }

    async function keyFor(userId: string, orgId: string, scopes: any = 'all') {
      const { key } = await keys.create({
        orgId,
        owner: { type: 'user', id: userId },
        name: 'fixture',
        scopes,
      });
      return key;
    }

    /** Requests authenticated by an API key (exempt from CSRF). */
    const as = (key: string) => ({
      get: (p: string) =>
        request(server)
          .get(V1 + p)
          .set('X-Xenon-API-Key', key),
      post: (p: string, body: any = {}) =>
        request(server)
          .post(V1 + p)
          .set('X-Xenon-API-Key', key)
          .send(body),
      patch: (p: string, body: any = {}) =>
        request(server)
          .patch(V1 + p)
          .set('X-Xenon-API-Key', key)
          .send(body),
      delete: (p: string) =>
        request(server)
          .delete(V1 + p)
          .set('X-Xenon-API-Key', key),
    });

    async function signIn(address: string) {
      const res = await request(server)
        .post(`${V1}/auth/login`)
        .send({ email: address, password: PASSWORD })
        .expect(200);
      return {
        cookie: (res.headers['set-cookie'] as any)[0].split(';')[0] as string,
        csrf: res.body.csrfToken as string,
      };
    }

    /** An org admin of a fresh organisation with an 'all' key. */
    async function orgWithAdmin() {
      const org = await newOrg();
      const admin = await person(org.id, 'org_admin');
      return { org, admin, key: await keyFor(admin.id, org.id) };
    }

    before(async () => {
      testDb = createTestDb('identity_api_test');
      db = testDb.db;
      fixtures = new UserService(db);
      keys = new ApiKeyService(db);
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: null,
        apiKey: 'identity-bootstrap',
        allowedOrigins: [],
        isMultiNode: false,
        devMode: false,
        publicUrl: PUBLIC_URL,
        loginLimiter: new LoginRateLimiter({ emailLimit: 1000 }),
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      if (server) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      if (testDb) await testDb.drop();
    });

    describe('GET /me', () => {
      it('for an API key: actor, organisation, effective permissions, no CSRF token', async () => {
        const { org } = await orgWithAdmin();
        const eng = await person(org.id, 'engineer');
        const key = await keyFor(eng.id, org.id, ['devices:read', 'keys:manage_own']);
        const res = await as(key).get('/me').expect(200);
        expect(res.body.actor).to.deep.equal({ type: 'user', id: eng.id });
        expect(res.body.email).to.equal(eng.email);
        expect(res.body.organization).to.include({ id: org.id, name: org.name });
        expect(res.body.organizations).to.deep.equal([
          { id: org.id, name: org.name, role: 'engineer' },
        ]);
        expect(res.body.role).to.equal('engineer');
        expect(res.body.permissions).to.have.members(['devices:read', 'keys:manage_own']);
        expect(res.body).to.not.have.property('csrfToken');
      });

      it('for a cookie: the CSRF token and the role permissions', async () => {
        const { org } = await orgWithAdmin();
        const viewer = await person(org.id, 'viewer');
        const { cookie, csrf } = await signIn(viewer.email);
        const res = await request(server).get(`${V1}/me`).set('Cookie', cookie).expect(200);
        expect(res.body.csrfToken).to.equal(csrf);
        expect(res.body.email).to.equal(viewer.email);
        expect(res.body.role).to.equal('viewer');
        expect(res.body.permissions).to.have.members(ROLE_PERMISSIONS.viewer);
      });

      it('for a platform admin: every permission', async () => {
        const pa = await person(DEFAULT_ORG_ID, 'org_admin', { platformAdmin: true });
        const res = await as(await keyFor(pa.id, DEFAULT_ORG_ID))
          .get('/me')
          .expect(200);
        expect(res.body.permissions).to.have.members([...ALL_PERMISSIONS]);
      });

      it('without credentials: 401', async () => {
        await request(server).get(`${V1}/me`).expect(401);
      });
    });

    describe('POST /session/organization', () => {
      it('switches a cookie session to an organisation the user belongs to', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const u = await person(a.org.id, 'engineer');
        await fixtures.addMembership(u.id, b.org.id, 'viewer');
        const { cookie, csrf } = await signIn(u.email);
        const res = await request(server)
          .post(`${V1}/session/organization`)
          .set('Cookie', cookie)
          .set('X-Xenon-CSRF', csrf)
          .send({ orgId: b.org.id })
          .expect(200);
        expect(res.body.organization.id).to.equal(b.org.id);
        expect(res.body.role).to.equal('viewer');
        expect(res.body.permissions).to.have.members(ROLE_PERMISSIONS.viewer);
        const me = await request(server).get(`${V1}/me`).set('Cookie', cookie).expect(200);
        expect(me.body.organization.id).to.equal(b.org.id);
        expect(me.body.role).to.equal('viewer');
      });

      it('to an organisation without membership: 404, session unchanged', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const u = await person(a.org.id, 'engineer');
        const { cookie, csrf } = await signIn(u.email);
        await request(server)
          .post(`${V1}/session/organization`)
          .set('Cookie', cookie)
          .set('X-Xenon-CSRF', csrf)
          .send({ orgId: b.org.id })
          .expect(404);
        await request(server)
          .post(`${V1}/session/organization`)
          .set('Cookie', cookie)
          .set('X-Xenon-CSRF', csrf)
          .send({ orgId: 'no_such_org' })
          .expect(404);
        const me = await request(server).get(`${V1}/me`).set('Cookie', cookie).expect(200);
        expect(me.body.organization.id).to.equal(a.org.id);
      });

      it('needs the CSRF header, and refuses API keys (400)', async () => {
        const a = await orgWithAdmin();
        const u = await person(a.org.id, 'engineer');
        const { cookie } = await signIn(u.email);
        await request(server)
          .post(`${V1}/session/organization`)
          .set('Cookie', cookie)
          .send({ orgId: a.org.id })
          .expect(403);
        await as(a.key).post('/session/organization', { orgId: a.org.id }).expect(400);
      });
    });

    describe('API keys', () => {
      it('an engineer sees only their own keys and cannot revoke another (404)', async () => {
        const { org } = await orgWithAdmin();
        const e1 = await person(org.id, 'engineer');
        const e2 = await person(org.id, 'engineer');
        const k1 = await keyFor(e1.id, org.id);
        await keyFor(e2.id, org.id);
        const listed = await as(k1).get('/api-keys').expect(200);
        expect(listed.body.keys.map((k: any) => k.owner.id)).to.deep.equal([e1.id]);

        const theirs = (await keys.list(org.id, { type: 'user', id: e2.id }))[0];
        await as(k1).delete(`/api-keys/${theirs.id}`).expect(404);
        expect((await keys.list(org.id, { type: 'user', id: e2.id }))[0].revokedAt).to.equal(null);

        const created = await as(k1)
          .post('/api-keys', { name: 'mine', scopes: ['devices:read'] })
          .expect(201);
        await as(k1).delete(`/api-keys/${created.body.record.id}`).expect(204);
      });

      it('an org admin sees and revokes every key of the org, never another org (404)', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const eng = await person(a.org.id, 'engineer');
        await keyFor(eng.id, a.org.id);
        const listed = await as(a.key).get('/api-keys').expect(200);
        const owners = listed.body.keys.map((k: any) => k.owner.id);
        expect(owners).to.have.members([a.admin.id, eng.id]);
        expect(listed.body.keys[0]).to.not.have.property('hash');

        const engKey = listed.body.keys.find((k: any) => k.owner.id === eng.id);
        await as(a.key).delete(`/api-keys/${engKey.id}`).expect(204);

        const foreign = (await keys.list(b.org.id))[0];
        await as(a.key).delete(`/api-keys/${foreign.id}`).expect(404);
      });

      it('returns the created key once with its record, and the key works', async () => {
        const { org } = await orgWithAdmin();
        const eng = await person(org.id, 'engineer');
        const k = await keyFor(eng.id, org.id);
        const res = await as(k).post('/api-keys', { name: 'ci', scopes: 'all' }).expect(201);
        expect(res.body.key).to.match(/^xk_/);
        expect(res.body.record).to.include({ name: 'ci', scopes: 'all' });
        expect(res.body.record.owner).to.deep.equal({ type: 'user', id: eng.id });
        await as(res.body.key).get('/me').expect(200);
        const listed = await as(k).get('/api-keys').expect(200);
        expect(JSON.stringify(listed.body)).to.not.include(res.body.key);
      });

      it("rejects '*', unknown and empty scopes (400)", async () => {
        const { key } = await orgWithAdmin();
        for (const scopes of [['*'], ['devices:read', 'nope'], '*', [], undefined]) {
          const res = await as(key).post('/api-keys', { name: 'x', scopes });
          expect(res.status, `scopes ${JSON.stringify(scopes)}`).to.equal(400);
        }
        await as(key).post('/api-keys', { scopes: 'all' }).expect(400); // no name
      });

      it("an engineer cannot mint a key beyond their own permissions; a narrowed key cannot mint 'all'", async () => {
        const { org } = await orgWithAdmin();
        const eng = await person(org.id, 'engineer');
        const k = await keyFor(eng.id, org.id);
        await as(k)
          .post('/api-keys', { name: 'x', scopes: ['devices:read', 'devices:maintain'] })
          .expect(403);
        const narrow = await keyFor(eng.id, org.id, ['keys:manage_own', 'devices:read']);
        await as(narrow).post('/api-keys', { name: 'x', scopes: 'all' }).expect(403);
        await as(narrow)
          .post('/api-keys', { name: 'x', scopes: ['sessions:create'] })
          .expect(403);
        await as(narrow)
          .post('/api-keys', { name: 'x', scopes: ['devices:read'] })
          .expect(201);
      });

      it('an org admin creates keys for a service account of the org only', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const sa = await fixtures.createServiceAccount(a.org.id, 'ci', 'engineer', a.admin.id);
        const foreignSa = await fixtures.createServiceAccount(
          b.org.id,
          'ci',
          'engineer',
          b.admin.id,
        );
        const res = await as(a.key)
          .post('/api-keys', { name: 'ci', scopes: 'all', serviceAccountId: sa.id })
          .expect(201);
        expect(res.body.record.owner).to.deep.equal({ type: 'service_account', id: sa.id });
        await as(a.key)
          .post('/api-keys', { name: 'ci', scopes: 'all', serviceAccountId: foreignSa.id })
          .expect(404);

        const eng = await person(a.org.id, 'engineer');
        await as(await keyFor(eng.id, a.org.id))
          .post('/api-keys', { name: 'ci', scopes: 'all', serviceAccountId: sa.id })
          .expect(403);
      });

      it('a viewer cannot manage keys (403)', async () => {
        const { org } = await orgWithAdmin();
        const v = await person(org.id, 'viewer');
        const k = await keyFor(v.id, org.id);
        await as(k).get('/api-keys').expect(403);
        await as(k).post('/api-keys', { name: 'x', scopes: 'all' }).expect(403);
      });
    });

    describe('members', () => {
      it('lists the members of the caller organisation only, without password hashes', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const eng = await person(a.org.id, 'engineer');
        const res = await as(a.key).get('/members').expect(200);
        expect(res.body.members.map((m: any) => m.id)).to.have.members([a.admin.id, eng.id]);
        expect(res.body.members.map((m: any) => m.id)).to.not.include(b.admin.id);
        const m = res.body.members.find((x: any) => x.id === eng.id);
        expect(Object.keys(m).sort()).to.deep.equal(
          ['breakGlass', 'email', 'id', 'lastLoginAt', 'name', 'role', 'status'].sort(),
        );
        expect(JSON.stringify(res.body)).to.not.include('scrypt$');
      });

      it('an engineer cannot manage members (403)', async () => {
        const { org } = await orgWithAdmin();
        const eng = await person(org.id, 'engineer');
        const k = await keyFor(eng.id, org.id);
        await as(k).get('/members').expect(403);
        await as(k)
          .post('/members/invite', { email: email('x'), role: 'viewer' })
          .expect(403);
      });

      it('invite returns a one-time URL and its expiry; bad role 400; existing member 409', async () => {
        const { org, admin, key } = await orgWithAdmin();
        const res = await as(key)
          .post('/members/invite', { email: email('Invitee'), role: 'engineer' })
          .expect(200);
        expect(res.body.url).to.match(new RegExp(`^${PUBLIC_URL}/`));
        expect(new Date(res.body.expiresAt).getTime()).to.be.greaterThan(Date.now());
        await as(key)
          .post('/members/invite', { email: email('x'), role: 'root' })
          .expect(400);
        await as(key)
          .post('/members/invite', { email: email('x'), role: 'platform_admin' })
          .expect(400);
        await as(key).post('/members/invite', { email: admin.email, role: 'viewer' }).expect(409);
        expect(org.id).to.be.a('string');
      });

      it('PATCH changes the role; another organisation member is 404', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const eng = await person(a.org.id, 'engineer');
        await as(a.key).patch(`/members/${eng.id}`, { role: 'viewer' }).expect(200);
        const m = await db.membership.findUnique({
          where: { userId_organizationId: { userId: eng.id, organizationId: a.org.id } },
        });
        expect(m.role).to.equal('viewer');
        await as(a.key).patch(`/members/${eng.id}`, { role: 'root' }).expect(400);
        await as(a.key).patch(`/members/${b.admin.id}`, { role: 'viewer' }).expect(404);
      });

      it('DELETE removes the membership, not the user', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const eng = await person(a.org.id, 'engineer');
        await as(a.key).delete(`/members/${eng.id}`).expect(204);
        expect(await db.membership.count({ where: { userId: eng.id } })).to.equal(0);
        expect(await db.user.findUnique({ where: { id: eng.id } })).to.not.equal(null);
        await as(a.key).delete(`/members/${eng.id}`).expect(404);
        await as(a.key).delete(`/members/${b.admin.id}`).expect(404);
      });

      it('the last org admin cannot demote or remove themselves (409)', async () => {
        const { org, admin, key } = await orgWithAdmin();
        const demote = await as(key).patch(`/members/${admin.id}`, { role: 'engineer' });
        expect(demote.status).to.equal(409);
        expect(demote.body.error).to.equal(ORG_ADMIN_NEEDED);
        const remove = await as(key).delete(`/members/${admin.id}`);
        expect(remove.status).to.equal(409);
        expect(remove.body.error).to.equal(ORG_ADMIN_NEEDED);
        const m = await db.membership.findUnique({
          where: { userId_organizationId: { userId: admin.id, organizationId: org.id } },
        });
        expect(m.role).to.equal('org_admin');

        // With a second admin the first may step down.
        const second = await person(org.id, 'org_admin');
        await as(key).patch(`/members/${admin.id}`, { role: 'engineer' }).expect(200);
        expect(second.id).to.be.a('string');
      });

      it('two org admins demoting each other at once: exactly one succeeds', async () => {
        const { org, admin: a1, key: k1 } = await orgWithAdmin();
        const a2 = await person(org.id, 'org_admin');
        const k2 = await keyFor(a2.id, org.id);
        const results = await Promise.all([
          as(k1).patch(`/members/${a2.id}`, { role: 'engineer' }),
          as(k2).patch(`/members/${a1.id}`, { role: 'engineer' }),
        ]);
        // The loser is refused either by the last-admin check (409) or, when the winner's demotion
        // committed before the loser's request was authorised, for no longer being an admin (403).
        const statuses = results.map((r) => r.status).sort();
        expect(statuses[0]).to.equal(200);
        expect([403, 409]).to.include(statuses[1]);
        expect(
          await db.membership.count({ where: { organizationId: org.id, role: 'org_admin' } }),
        ).to.equal(1);
      });

      it('two removals of the last two admins at once: exactly one succeeds', async () => {
        const { org, admin: a1, key: k1 } = await orgWithAdmin();
        const a2 = await person(org.id, 'org_admin');
        const k2 = await keyFor(a2.id, org.id);
        const results = await Promise.all([
          as(k1).delete(`/members/${a2.id}`),
          as(k2).delete(`/members/${a1.id}`),
        ]);
        expect(results.map((r) => r.status).sort()).to.deep.equal([204, 409]);
        expect(
          await db.membership.count({ where: { organizationId: org.id, role: 'org_admin' } }),
        ).to.equal(1);
      });
    });

    describe('disabling org admins (service level: no route disables users)', () => {
      const failure = (p: Promise<unknown>) =>
        p.then(
          () => undefined,
          (e: Error) => e,
        );

      it('the last active org admin cannot be disabled (LastAdminError)', async () => {
        const users: UserService = (server as any).userService;
        const { org, admin } = await orgWithAdmin();
        const err = await failure(users.setStatus(admin.id, 'disabled'));
        expect(err).to.be.instanceOf(LastAdminError);
        expect(err?.message).to.equal(ORG_ADMIN_NEEDED);
        expect((await db.user.findUnique({ where: { id: admin.id } })).status).to.equal('active');

        // A disabled second admin does not count; an active one does.
        const second = await person(org.id, 'org_admin');
        await db.user.update({ where: { id: second.id }, data: { status: 'disabled' } });
        expect(await failure(users.setStatus(admin.id, 'disabled'))).to.be.instanceOf(
          LastAdminError,
        );
        await users.setStatus(second.id, 'active');
        await users.setStatus(admin.id, 'disabled');
        expect((await db.user.findUnique({ where: { id: admin.id } })).status).to.equal('disabled');
      });

      it('a disabled admin does not count when the active one steps down (409)', async () => {
        const { org, admin, key } = await orgWithAdmin();
        const second = await person(org.id, 'org_admin');
        await db.user.update({ where: { id: second.id }, data: { status: 'disabled' } });
        const res = await as(key).patch(`/members/${admin.id}`, { role: 'engineer' });
        expect(res.status).to.equal(409);
        expect(res.body.error).to.equal(ORG_ADMIN_NEEDED);
      });

      it('disabling one admin while the other is demoted: exactly one succeeds', async () => {
        const users: UserService = (server as any).userService;
        const { org, admin: a1 } = await orgWithAdmin();
        const a2 = await person(org.id, 'org_admin');
        const results = await Promise.allSettled([
          users.setStatus(a1.id, 'disabled'),
          users.changeRole(org.id, a2.id, 'engineer'),
        ]);
        expect(results.map((r) => r.status).sort()).to.deep.equal(['fulfilled', 'rejected']);
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(rejected.reason).to.be.instanceOf(LastAdminError);
        const activeAdmins = await db.membership.count({
          where: { organizationId: org.id, role: 'org_admin', user: { status: 'active' } },
        });
        expect(activeAdmins).to.equal(1);
      });

      it('a promotion committing while a disable of the same user waits: the org keeps an active admin', async () => {
        const users: UserService = (server as any).userService;
        const { org, admin: a } = await orgWithAdmin();
        const x = await person(org.id, 'engineer');
        const pa = await person(null, 'viewer', { platformAdmin: true });

        // Holds the platform-admin locks (a platform admin's row and the advisory lock), so the
        // disable below pauses at its platform-admin check, wherever that sits in the transaction.
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let held!: () => void;
        const holding = new Promise<void>((r) => (held = r));
        const holder = db.$transaction(
          async (tx: any) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${pa.id} FOR UPDATE`;
            await tx.$queryRawUnsafe(
              `SELECT pg_advisory_xact_lock(${PLATFORM_ADMIN_LOCK_KEY})::text AS locked`,
            );
            held();
            await gate;
          },
          { timeout: 30_000 },
        );
        await holding;

        const failure = (p: Promise<unknown>) =>
          p.then(
            () => undefined,
            (e: Error) => e,
          );
        const disabling = failure(users.setStatus(x.id, 'disabled'));
        await new Promise((r) => setTimeout(r, 300));
        // Meanwhile x becomes an org admin and the old admin steps down (x counts as the other).
        await users.changeRole(org.id, x.id, 'org_admin');
        await users.changeRole(org.id, a.id, 'engineer');
        release();
        await holder;
        const outcome = await disabling;

        const activeAdmins = await db.membership.count({
          where: { organizationId: org.id, role: 'org_admin', user: { status: 'active' } },
        });
        expect(activeAdmins).to.be.greaterThan(0);
        expect(outcome).to.be.instanceOf(LastAdminError);
      });
    });

    describe('role grants never exceed the grantor', () => {
      /** An org admin's key narrowed to member management plus a viewer's permissions. */
      async function narrowAdmin() {
        const { org, admin } = await orgWithAdmin();
        const key = await keyFor(admin.id, org.id, [
          'members:manage',
          'devices:read',
          'streams:view',
          'artifacts:read',
        ]);
        return { org, key };
      }

      it('invite: only roles whose permissions the key holds', async () => {
        const { key } = await narrowAdmin();
        await as(key)
          .post('/members/invite', { email: email('g'), role: 'org_admin' })
          .expect(403);
        await as(key)
          .post('/members/invite', { email: email('g'), role: 'engineer' })
          .expect(403);
        await as(key)
          .post('/members/invite', { email: email('g'), role: 'viewer' })
          .expect(200);
      });

      it('PATCH /members/:id: cannot promote beyond the key', async () => {
        const { org, key } = await narrowAdmin();
        const v = await person(org.id, 'viewer');
        await as(key).patch(`/members/${v.id}`, { role: 'org_admin' }).expect(403);
        await as(key).patch(`/members/${v.id}`, { role: 'engineer' }).expect(403);
        const m = await db.membership.findUnique({
          where: { userId_organizationId: { userId: v.id, organizationId: org.id } },
        });
        expect(m.role).to.equal('viewer');
      });

      describe('a member who holds more than the key (final review, important 4)', () => {
        /** A narrowed key whose org also has a second org admin and an engineer. */
        async function setup() {
          const { org, key } = await narrowAdmin();
          const admin2 = await person(org.id, 'org_admin');
          const eng = await person(org.id, 'engineer');
          const viewer = await person(org.id, 'viewer');
          return { org, key, admin2, eng, viewer };
        }
        const roleOf = async (orgId: string, userId: string) =>
          (
            await db.membership.findUnique({
              where: { userId_organizationId: { userId, organizationId: orgId } },
            })
          )?.role;

        it('reset-link: 403 for an org admin or engineer, 200 for a viewer', async () => {
          const { key, admin2, eng, viewer } = await setup();
          await as(key).post(`/members/${admin2.id}/reset-link`).expect(403);
          await as(key).post(`/members/${eng.id}/reset-link`).expect(403);
          await as(key).post(`/members/${viewer.id}/reset-link`).expect(200);
        });

        it('DELETE /members/:id: 403 for an org admin or engineer, 204 for a viewer', async () => {
          const { org, key, admin2, eng, viewer } = await setup();
          await as(key).delete(`/members/${admin2.id}`).expect(403);
          await as(key).delete(`/members/${eng.id}`).expect(403);
          expect(await roleOf(org.id, admin2.id)).to.equal('org_admin');
          expect(await roleOf(org.id, eng.id)).to.equal('engineer');
          await as(key).delete(`/members/${viewer.id}`).expect(204);
        });

        it('PATCH /members/:id: cannot demote a member who holds more than the key', async () => {
          const { org, key, admin2, eng } = await setup();
          await as(key).patch(`/members/${admin2.id}`, { role: 'viewer' }).expect(403);
          await as(key).patch(`/members/${eng.id}`, { role: 'viewer' }).expect(403);
          expect(await roleOf(org.id, admin2.id)).to.equal('org_admin');
          expect(await roleOf(org.id, eng.id)).to.equal('engineer');
        });

        it('still 404 for someone who is not a member', async () => {
          const { key } = await setup();
          const outsider = await person(await newOrg().then((o: any) => o.id), 'viewer');
          await as(key).post(`/members/${outsider.id}/reset-link`).expect(404);
          await as(key).delete(`/members/${outsider.id}`).expect(404);
          await as(key).patch(`/members/${outsider.id}`, { role: 'viewer' }).expect(404);
        });

        it('a narrowed platform-admin key cannot reset an account that holds more', async () => {
          const pa = await person(DEFAULT_ORG_ID, 'org_admin', { platformAdmin: true });
          const narrowPa = await keyFor(pa.id, DEFAULT_ORG_ID, [
            'members:manage',
            'devices:read',
            'streams:view',
            'artifacts:read',
          ]);
          const otherPa = await person(DEFAULT_ORG_ID, 'viewer', { platformAdmin: true });
          const elsewhere = await orgWithAdmin();
          await as(narrowPa).post(`/members/${otherPa.id}/reset-link`).expect(403);
          await as(narrowPa).post(`/members/${elsewhere.admin.id}/reset-link`).expect(403);
          const plain = await person(await newOrg().then((o: any) => o.id), 'viewer');
          await as(narrowPa).post(`/members/${plain.id}/reset-link`).expect(200);
        });
      });

      it('service accounts: create and re-role only within the key', async () => {
        const { key } = await narrowAdmin();
        await as(key).post('/service-accounts', { name: 'x', role: 'org_admin' }).expect(403);
        const sa = (
          await as(key).post('/service-accounts', { name: 'v', role: 'viewer' }).expect(201)
        ).body.serviceAccount;
        await as(key).patch(`/service-accounts/${sa.id}`, { role: 'engineer' }).expect(403);
        await as(key).patch(`/service-accounts/${sa.id}`, { disabled: true }).expect(200);
      });

      it('service accounts: cannot disable or demote an account that holds more than the key', async () => {
        const { org, key } = await narrowAdmin();
        const account = (role: string) =>
          db.serviceAccount.create({
            data: { organizationId: org.id, name: `${role} sa`, role, createdBy: 'test' },
          });
        const adminSa = await account('org_admin');
        const engSa = await account('engineer');
        for (const sa of [adminSa, engSa]) {
          await as(key).patch(`/service-accounts/${sa.id}`, { disabled: true }).expect(403);
          await as(key).patch(`/service-accounts/${sa.id}`, { role: 'viewer' }).expect(403);
          const row = await db.serviceAccount.findUnique({ where: { id: sa.id } });
          expect(row.disabledAt).to.equal(null);
          expect(row.role).to.equal(sa.role);
        }
        const viewerSa = await account('viewer');
        await as(key).patch(`/service-accounts/${viewerSa.id}`, { disabled: true }).expect(200);
        await as(key).patch('/service-accounts/sa_unknown', { disabled: true }).expect(404);
        // A role the Hub does not know counts as holding everything (fail closed).
        const odd = await account('org_admin');
        await db.$executeRawUnsafe(
          `UPDATE service_accounts SET role = 'mystery' WHERE id = $1`,
          odd.id,
        );
        await as(key).patch(`/service-accounts/${odd.id}`, { disabled: true }).expect(403);
      });

      it('DELETE /api-keys/:id: cannot revoke a key whose owner holds more than the caller', async () => {
        const { org, admin } = await orgWithAdmin();
        const narrow = await keyFor(admin.id, org.id, [
          'keys:manage',
          'members:manage',
          'devices:read',
          'streams:view',
          'artifacts:read',
        ]);
        const keyId = async (ownerType: 'user' | 'service_account', ownerId: string) =>
          (
            await keys.create({
              orgId: org.id,
              owner: { type: ownerType, id: ownerId },
              name: 'target',
              scopes: 'all',
            })
          ).record.id;
        const admin2 = await person(org.id, 'org_admin');
        const eng = await person(org.id, 'engineer');
        const viewer = await person(org.id, 'viewer');
        const adminSa = await db.serviceAccount.create({
          data: { organizationId: org.id, name: 'admin sa', role: 'org_admin', createdBy: 'test' },
        });
        const refused = [
          await keyId('user', admin2.id),
          await keyId('user', eng.id),
          await keyId('service_account', adminSa.id),
        ];
        for (const id of refused) {
          await as(narrow).delete(`/api-keys/${id}`).expect(403);
          const row = await db.apiKey.findUnique({ where: { id } });
          expect(row.revokedAt).to.equal(null);
        }
        await as(narrow)
          .delete(`/api-keys/${await keyId('user', viewer.id)}`)
          .expect(204);
        // The caller's own keys, even one holding more than the narrowed key.
        await as(narrow)
          .delete(`/api-keys/${await keyId('user', admin.id)}`)
          .expect(204);
        await as(narrow).delete('/api-keys/key_unknown').expect(404);
      });
    });

    describe('reset links', () => {
      it('an org admin may issue one for a user whose memberships are all in the org', async () => {
        const { org, key } = await orgWithAdmin();
        const eng = await person(org.id, 'engineer');
        const res = await as(key).post(`/members/${eng.id}/reset-link`).expect(200);
        expect(res.body.url).to.match(new RegExp(`^${PUBLIC_URL}/`));
        expect(res.body.expiresAt).to.be.a('string');
      });

      it('a user who also belongs elsewhere: 403 for the org admin, 200 for a platform admin', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const multi = await person(a.org.id, 'engineer');
        await fixtures.addMembership(multi.id, b.org.id, 'viewer');
        await as(a.key).post(`/members/${multi.id}/reset-link`).expect(403);

        const pa = await person(DEFAULT_ORG_ID, 'org_admin', { platformAdmin: true });
        await as(await keyFor(pa.id, DEFAULT_ORG_ID))
          .post(`/members/${multi.id}/reset-link`)
          .expect(200);
      });

      it('a user of another organisation only: 404; a platform admin member: 403', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        await as(a.key).post(`/members/${b.admin.id}/reset-link`).expect(404);
        const paMember = await person(a.org.id, 'engineer', { platformAdmin: true });
        await as(a.key).post(`/members/${paMember.id}/reset-link`).expect(403);
      });
    });

    describe('last platform admin', () => {
      it('cannot be disabled or lose the flag (LastAdminError, 409 on the API)', async () => {
        const users: UserService = (server as any).userService;
        await db.user.updateMany({
          where: { platformAdmin: true },
          data: { platformAdmin: false },
        });
        // No membership: only the platform-admin guard is in play here.
        const only = await person(null, 'viewer', { platformAdmin: true });

        const disable = await users.setStatus(only.id, 'disabled').then(
          () => undefined,
          (e: Error) => e,
        );
        expect(disable).to.be.instanceOf(LastAdminError);
        const unflag = await users.setPlatformAdmin(only.id, false).then(
          () => undefined,
          (e: Error) => e,
        );
        expect(unflag).to.be.instanceOf(LastAdminError);
        const row = await db.user.findUnique({ where: { id: only.id } });
        expect(row).to.include({ status: 'active', platformAdmin: true });

        // A second active platform admin lifts the guard.
        const other = await person(null, 'viewer', { platformAdmin: true });
        await users.setStatus(only.id, 'disabled');
        const third = await users.setPlatformAdmin(other.id, false).then(
          () => undefined,
          (e: Error) => e,
        );
        expect(third).to.be.instanceOf(LastAdminError);
      });

      it('two platform admins disabling each other at once: exactly one succeeds', async () => {
        const users: UserService = (server as any).userService;
        await db.user.updateMany({
          where: { platformAdmin: true },
          data: { platformAdmin: false },
        });
        const p1 = await person(null, 'viewer', { platformAdmin: true });
        const p2 = await person(null, 'viewer', { platformAdmin: true });
        const results = await Promise.allSettled([
          users.setStatus(p1.id, 'disabled'),
          users.setStatus(p2.id, 'disabled'),
        ]);
        expect(results.map((r) => r.status).sort()).to.deep.equal(['fulfilled', 'rejected']);
        expect(await db.user.count({ where: { platformAdmin: true, status: 'active' } })).to.equal(
          1,
        );
      });
    });

    describe('service accounts', () => {
      it('an org admin creates, lists and disables them; other org 404; engineer 403', async () => {
        const a = await orgWithAdmin();
        const b = await orgWithAdmin();
        const created = await as(a.key)
          .post('/service-accounts', { name: 'ci', role: 'engineer' })
          .expect(201);
        const sa = created.body.serviceAccount;
        expect(sa).to.include({ name: 'ci', role: 'engineer', createdBy: a.admin.id });
        await as(a.key)
          .post('/service-accounts', { name: 'x', role: 'platform_admin' })
          .expect(400);

        const listed = await as(a.key).get('/service-accounts').expect(200);
        expect(listed.body.serviceAccounts.map((s: any) => s.id)).to.deep.equal([sa.id]);

        const saKey = (
          await as(a.key)
            .post('/api-keys', { name: 'ci', scopes: 'all', serviceAccountId: sa.id })
            .expect(201)
        ).body.key;
        await as(saKey).get('/me').expect(200);
        const patched = await as(a.key)
          .patch(`/service-accounts/${sa.id}`, { role: 'viewer', disabled: true })
          .expect(200);
        expect(patched.body.serviceAccount.role).to.equal('viewer');
        expect(patched.body.serviceAccount.disabledAt).to.be.a('string');
        await as(saKey).get('/me').expect(401);
        await as(a.key).patch(`/service-accounts/${sa.id}`, { disabled: false }).expect(200);
        await as(saKey).get('/me').expect(200);

        await as(b.key).patch(`/service-accounts/${sa.id}`, { disabled: true }).expect(404);
        const eng = await person(a.org.id, 'engineer');
        await as(await keyFor(eng.id, a.org.id))
          .get('/service-accounts')
          .expect(403);
      });
    });

    describe('organizations', () => {
      it('a platform admin creates organisations with unique slugs and lists them', async () => {
        const pa = await person(DEFAULT_ORG_ID, 'org_admin', { platformAdmin: true });
        const k = await keyFor(pa.id, DEFAULT_ORG_ID);
        const first = await as(k).post('/organizations', { name: 'Acme QA' }).expect(201);
        expect(first.body.organization).to.include({ name: 'Acme QA', slug: 'acme-qa' });
        const second = await as(k).post('/organizations', { name: 'Acme  QA!' }).expect(201);
        expect(second.body.organization.slug).to.not.equal('acme-qa');
        expect(second.body.organization.slug).to.match(/^acme-qa/);
        await as(k).post('/organizations', { name: '  ' }).expect(400);
        const listed = await as(k).get('/organizations').expect(200);
        const ids = listed.body.organizations.map((o: any) => o.id);
        expect(ids).to.include.members([
          DEFAULT_ORG_ID,
          first.body.organization.id,
          second.body.organization.id,
        ]);
      });

      it('an org admin cannot (403)', async () => {
        const { key } = await orgWithAdmin();
        await as(key).get('/organizations').expect(403);
        await as(key).post('/organizations', { name: 'Nope' }).expect(403);
      });
    });
  },
);
