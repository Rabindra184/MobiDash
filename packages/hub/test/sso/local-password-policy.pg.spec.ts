/**
 * Local passwords off and break-glass admins (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md,
 * "Local passwords and break-glass", builder-check answers 3 and 5), on the real Hub against a real
 * Postgres. Also the two cross-organisation rulings: an SSO-managed user is never attached by an
 * invitation or given a password, and switching into an SSO organisation caps the session.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import request from 'supertest';
import { secretsFromEnv } from '../../src/ai/secrets';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { sha256Hex } from '../../src/auth/secrets';
import { LastAdminError, UserService } from '../../src/auth/UserService';
import { UserSessionService } from '../../src/auth/UserSessionService';
import type { UserTokenService } from '../../src/auth/UserTokenService';
import { LOGIN_FAILED } from '../../src/routers/auth.router';
import { createHubServer } from '../../src/server';
import {
  SsoConfigError,
  SsoConfigService,
  localPasswordsAllowed,
} from '../../src/sso/SsoConfigService';
import { FAKE_CLIENT_ID, FakeEntra } from '../support/FakeEntra';
import { openEvents, settle, within } from '../support/eventsStream';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';
const SECRET_KEY = 'q'.repeat(40);
const CLIENT_SECRET = 'fake-client-secret-value-4321';
const PASSWORD = 'local password policy test';
const BOOTSTRAP = 'policy-bootstrap-key';
const ROLE_MAP = { 'Xenon.Admin': 'org_admin', 'Xenon.Viewer': 'viewer' } as const;

type Role = 'org_admin' | 'engineer' | 'viewer';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'local-password policy and break-glass (real Postgres)',
  function () {
    this.timeout(120_000);
    let testDb: TestDb;
    let db: any;
    let entra: FakeEntra;
    let base: string;
    let server: http.Server;
    let users: UserService;
    let tokens: UserTokenService;
    let keys: ApiKeyService;
    let sessions: UserSessionService;
    const servers: http.Server[] = [];
    let savedSecretsKey: string | undefined;
    let n = 0;

    async function boot(
      limiter: LoginRateLimiter,
      nodeToken: string | null = null,
    ): Promise<http.Server> {
      const s = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken,
        apiKey: BOOTSTRAP,
        allowedOrigins: [],
        isMultiNode: nodeToken !== null,
        devMode: false,
        publicUrl: 'http://localhost:4723',
        // Reset links are "emailed" to a port nobody listens on: the link is made, sending fails.
        smtpUrl: 'smtp://127.0.0.1:9',
        smtpFrom: 'hub@example.com',
        loginLimiter: limiter,
        ssoAuthorityBase: base,
      });
      await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
      servers.push(s);
      return s;
    }

    async function org(label = 'org') {
      const id = `${label}_${++n}_${randomUUID().slice(0, 6)}`;
      await db.organization.create({
        data: { id, name: `${label} ${id}`, slug: `s-${id}`.replace(/_/g, '-') },
      });
      return id;
    }

    /** SSO on with local passwords off unless `over` says otherwise. */
    async function configure(orgId: string, over: Record<string, unknown> = {}) {
      const secrets = secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any);
      await db.ssoConfig.create({
        data: {
          organizationId: orgId,
          tenantId: over.tenantId ?? randomUUID(),
          clientId: FAKE_CLIENT_ID,
          clientSecretEnc: secrets.seal(CLIENT_SECRET, orgId),
          clientSecretHint: '4321',
          roleMap: ROLE_MAP,
          enabled: true,
          localPasswords: false,
          sessionMaxMinutes: 60,
          testedAt: new Date(),
          ...over,
        },
      });
    }

    async function person(
      orgId: string,
      role: Role,
      opts: { breakGlass?: boolean; password?: boolean } = {},
    ) {
      const email = `p${++n}-${randomUUID().slice(0, 6)}@example.com`;
      const user = await users.createUser({
        email,
        name: `P${n}`,
        ...(opts.password === false ? {} : { password: PASSWORD }),
      });
      await users.addMembership(user.id, orgId, role);
      if (opts.breakGlass) {
        await db.membership.update({
          where: { userId_organizationId: { userId: user.id, organizationId: orgId } },
          data: { breakGlass: true },
        });
      }
      return { id: user.id as string, email };
    }

    async function keyOf(orgId: string, userId: string): Promise<string> {
      return (
        await keys.create({ orgId, owner: { type: 'user', id: userId }, name: 'k', scopes: 'all' })
      ).key;
    }

    const asKey = (key: string) => ({ 'X-Xenon-API-Key': key });
    const login = (email: string, password = PASSWORD, s: http.Server = server) =>
      request(s).post(`${V1}/auth/login`).send({ email, password });
    const cookieOf = (res: request.Response) =>
      ((res.headers['set-cookie'] as unknown as string[])[0] as string).split(';')[0];
    const adminOf = (orgId: string, id: string): any => ({
      orgId,
      actor: { type: 'user', id },
      role: 'org_admin',
      platformAdmin: false,
      scopes: 'all',
      via: 'key',
    });

    async function rejection(p: Promise<unknown>): Promise<Error> {
      try {
        await p;
      } catch (err) {
        return err as Error;
      }
      throw new Error('expected a rejection');
    }

    /** The background forgot-password job either makes a reset token or not; wait it out. */
    async function resetTokensAfterForgot(email: string, userId: string): Promise<number> {
      await request(server).post(`${V1}/auth/forgot-password`).send({ email }).expect(202);
      for (let i = 0; i < 20; i++) {
        const count = await db.userToken.count({ where: { userId, purpose: 'password_reset' } });
        if (count > 0) return count;
        await new Promise((r) => setTimeout(r, 50));
      }
      return 0;
    }

    before(async () => {
      savedSecretsKey = process.env.XENON_SECRETS_KEY;
      process.env.XENON_SECRETS_KEY = SECRET_KEY;
      testDb = createTestDb('local_pw_policy');
      db = testDb.db;
      entra = new FakeEntra();
      base = (await entra.start()).baseUrl;
      server = await boot(new LoginRateLimiter({ emailLimit: 1000 }));
      users = (server as any).userService;
      tokens = (server as any).userTokens;
      keys = new ApiKeyService(db);
      sessions = new UserSessionService(db);
    });

    after(async () => {
      for (const s of servers) {
        const closed = new Promise((resolve) => s.close(resolve));
        s.closeAllConnections();
        await closed;
      }
      await entra.stop();
      if (testDb) await testDb.drop();
      if (savedSecretsKey === undefined) delete process.env.XENON_SECRETS_KEY;
      else process.env.XENON_SECRETS_KEY = savedSecretsKey;
    });

    it('with local passwords off a non-break-glass user cannot sign in, reset or request a reset', async () => {
      const o = await org();
      await person(o, 'org_admin', { breakGlass: true });
      const u = await person(o, 'engineer');
      // A reset link handed out while passwords were still allowed.
      await configure(o, { localPasswords: true });
      const link = await tokens.createReset(u.id);
      const token = link.url.split('/').pop()!;
      await db.ssoConfig.update({ where: { organizationId: o }, data: { localPasswords: false } });

      // The same answer as a wrong password: nothing says the password was right.
      const refused = await login(u.email).expect(401);
      const wrong = await login(u.email, 'not the password at all').expect(401);
      expect(refused.body).to.deep.equal({ error: LOGIN_FAILED });
      expect(refused.body).to.deep.equal(wrong.body);
      expect(refused.headers['set-cookie']).to.equal(undefined);
      expect(await localPasswordsAllowed(db, o, u.id)).to.equal(false);

      // The link no longer works, and is not used up.
      await request(server).post(`${V1}/auth/token`).send({ token }).expect(404);
      const reset = await request(server)
        .post(`${V1}/auth/reset-password`)
        .send({ token, password: 'a brand new password' })
        .expect(404);
      expect(reset.body).to.deep.equal({ error: 'This link is invalid or has expired' });
      const before = await db.user.findUnique({ where: { id: u.id } });
      expect(await db.userToken.count({ where: { userId: u.id, usedAt: null } })).to.equal(1);
      expect(await login(u.email).then((r) => r.status)).to.equal(401);
      expect((await db.user.findUnique({ where: { id: u.id } })).passwordHash).to.equal(
        before.passwordHash,
      );

      // No new link, by an admin or by email.
      await rejection(tokens.createReset(u.id));
      await db.userToken.deleteMany({ where: { userId: u.id } });
      expect(await resetTokensAfterForgot(u.email, u.id)).to.equal(0);

      // The same user of an organisation without the policy still gets one (the check above works).
      const free = await org('free');
      const f = await person(free, 'engineer');
      expect(await resetTokensAfterForgot(f.email, f.id)).to.equal(1);
    });

    it('a password sign-in starts only in an organisation that allows local passwords', async () => {
      const sso = await org('aaa');
      await configure(sso);
      const local = await org('zzz');
      const u = await person(sso, 'engineer');
      await users.addMembership(u.id, local, 'viewer');
      const res = await login(u.email).expect(200);
      expect(res.body.organizations.map((x: any) => x.id)).to.deep.equal([local]);
      const row = await db.userSession.findFirst({ where: { userId: u.id } });
      expect(row.organizationId).to.equal(local);
      // And the session cannot be switched into the SSO organisation.
      await request(server)
        .post(`${V1}/session/organization`)
        .set({ Cookie: cookieOf(res), 'X-Xenon-CSRF': res.body.csrfToken })
        .send({ orgId: sso })
        .expect(404);
      expect((await db.userSession.findUnique({ where: { id: row.id } })).organizationId).to.equal(
        local,
      );
    });

    it('a break-glass admin still can and it is audited auth.sso.break_glass_login', async () => {
      const o = await org();
      await configure(o);
      const bg = await person(o, 'org_admin', { breakGlass: true });
      const res = await login(bg.email).expect(200);
      expect(res.body.organizations.map((x: any) => x.id)).to.deep.equal([o]);
      await request(server).get(`${V1}/me`).set('Cookie', cookieOf(res)).expect(200);
      const events = await db.auditEvent.findMany({
        where: { organizationId: o, action: 'auth.sso.break_glass_login' },
      });
      expect(events).to.have.length(1);
      expect(events[0]).to.include({
        actorType: 'user',
        actorId: bg.id,
        targetType: 'user',
        targetId: bg.id,
        outcome: 'success',
      });
      // A sign-in of an organisation without the policy is no break-glass use.
      const free = await org('free');
      const f = await person(free, 'org_admin');
      await login(f.email).expect(200);
      expect(
        await db.auditEvent.count({
          where: { organizationId: free, action: 'auth.sso.break_glass_login' },
        }),
      ).to.equal(0);

      // They may still reset their password.
      const link = await tokens.createReset(bg.id);
      await request(server)
        .post(`${V1}/auth/reset-password`)
        .send({ token: link.url.split('/').pop(), password: 'the next break glass pw' })
        .expect(200);
      await login(bg.email, 'the next break glass pw').expect(200);
    });

    it('sign-in uses the existing rate limiter for break-glass', async () => {
      const strict = await boot(new LoginRateLimiter({ emailLimit: 2 }));
      const o = await org();
      await configure(o);
      const bg = await person(o, 'org_admin', { breakGlass: true });
      await login(bg.email, 'wrong password one', strict).expect(401);
      await login(bg.email, 'wrong password two', strict).expect(401);
      const blocked = await login(bg.email, PASSWORD, strict).expect(429);
      expect(blocked.headers['retry-after']).to.be.a('string');
      // A refused non-break-glass sign-in counts as a failure too (never as a success).
      const u = await person(o, 'engineer');
      await login(u.email, PASSWORD, strict).expect(401);
      await login(u.email, PASSWORD, strict).expect(401);
      await login(u.email, PASSWORD, strict).expect(429);
    });

    it('turning local passwords off revokes password sessions of non-break-glass users', async () => {
      const o = await org();
      const tenantId = entra.tenantId;
      await db.ssoConfig.deleteMany({ where: { tenantId } });
      await configure(o, { tenantId, localPasswords: true });
      const bg = await person(o, 'org_admin', { breakGlass: true });
      const u = await person(o, 'engineer');
      const other = await org('other');
      await users.addMembership(u.id, other, 'viewer');
      const bgCookie = cookieOf(await login(bg.email).expect(200));
      const inOrg = await sessions.create(u.id, o, { method: 'password' });
      const inOther = await sessions.create(u.id, other, { method: 'password' });
      // An SSO-managed person's session is not a password session.
      const ssoUser = await users.createUser({ email: `sso${++n}@example.com` });
      await db.userIdentity.create({
        data: { userId: ssoUser.id, organizationId: o, tenantId, oid: randomUUID() },
      });
      await db.membership.create({
        data: { userId: ssoUser.id, organizationId: o, role: 'viewer', source: 'sso' },
      });
      const ssoSession = await sessions.create(ssoUser.id, o, { method: 'sso', maxAgeMs: 60_000 });

      const svc = new SsoConfigService(
        db,
        secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any),
        'https://hub.example.com',
        undefined,
        undefined,
        base,
      );
      await svc.save(o, adminOf(o, bg.id), {
        tenantId,
        clientId: FAKE_CLIENT_ID,
        roleMap: ROLE_MAP,
        localPasswords: false,
        sessionMaxMinutes: 60,
        apiKeyMaxDays: 90,
      });
      expect((await db.ssoConfig.findUnique({ where: { organizationId: o } })).enabled).to.equal(
        true,
      );
      expect(await sessions.verify(inOrg.token)).to.equal(null);
      expect(await sessions.verify(inOther.token)).to.not.equal(null);
      expect(await sessions.verify(ssoSession.token)).to.not.equal(null);
      await request(server).get(`${V1}/me`).set('Cookie', bgCookie).expect(200);

      // Enabling SSO whose saved setting already has local passwords off does the same.
      await svc.disable(o, adminOf(o, bg.id));
      const again = await sessions.create(u.id, o, { method: 'password' });
      await svc.enable(o, adminOf(o, bg.id));
      expect(await sessions.verify(again.token)).to.equal(null);
      await db.ssoConfig.delete({ where: { organizationId: o } });
    });

    describe('live event streams', () => {
      // The events stream is on the v1 path, which a multi-node Hub with a Node token mounts.
      let hub: http.Server;
      before(async () => {
        hub = await boot(new LoginRateLimiter({ emailLimit: 1000 }), 'enroll-me');
        users = (hub as any).userService;
      });
      after(() => {
        users = (server as any).userService;
      });
      const baseUrl = () => `http://127.0.0.1:${(hub.address() as any).port}`;

      it("enabling SSO with local passwords off closes the password sessions' streams at once", async () => {
        const o = await org();
        const tenantId = entra.tenantId;
        await db.ssoConfig.deleteMany({ where: { tenantId } });
        await configure(o, { tenantId, enabled: false });
        const bg = await person(o, 'org_admin', { breakGlass: true });
        const u = await person(o, 'engineer');
        const uCookie = cookieOf(await login(u.email, PASSWORD, hub).expect(200));
        const passwordLive = await openEvents(baseUrl(), { Cookie: uCookie }, hub);
        const keyLive = await openEvents(baseUrl(), asKey(await keyOf(o, u.id)), hub);
        const bgLive = await openEvents(baseUrl(), asKey(await keyOf(o, bg.id)), hub);
        try {
          const started = Date.now();
          await request(hub)
            .post(`${V1}/auth/sso/config/enable`)
            .set(asKey(await keyOf(o, bg.id)))
            .expect(200);
          expect(await within(passwordLive.closed, 2_000), 'password stream closed').to.equal(true);
          expect(Date.now() - started).to.be.below(2_000);
          expect(await passwordLive.closed).to.equal('no longer allowed to watch');
          // Only password sessions end: keys and the break-glass admin keep theirs.
          await settle();
          expect(keyLive.isOpen(), "the user's key stream stays").to.equal(true);
          expect(bgLive.isOpen(), "the admin's stream stays").to.equal(true);
        } finally {
          for (const l of [passwordLive, keyLive, bgLive]) l.destroy();
          await db.ssoConfig.delete({ where: { organizationId: o } });
        }
      });

      it("withdrawing break-glass closes that person's password session streams at once", async () => {
        const o = await org();
        const tenantId = entra.tenantId;
        await db.ssoConfig.deleteMany({ where: { tenantId } });
        await configure(o, { tenantId });
        const bg1 = await person(o, 'org_admin', { breakGlass: true });
        const bg2 = await person(o, 'org_admin', { breakGlass: true });
        const bg1Cookie = cookieOf(await login(bg1.email, PASSWORD, hub).expect(200));
        const bg2Cookie = cookieOf(await login(bg2.email, PASSWORD, hub).expect(200));
        const live = await openEvents(baseUrl(), { Cookie: bg2Cookie }, hub);
        const other = await openEvents(baseUrl(), { Cookie: bg1Cookie }, hub);
        try {
          const started = Date.now();
          await request(hub)
            .put(`${V1}/users/${bg2.id}/break-glass`)
            .set(asKey(await keyOf(o, bg1.id)))
            .send({ value: false })
            .expect((res) => expect(res.status).to.be.within(200, 204));
          expect(await within(live.closed, 2_000), 'withdrawn stream closed').to.equal(true);
          expect(Date.now() - started).to.be.below(2_000);
          expect(await live.closed).to.equal('no longer allowed to watch');
          await settle();
          expect(other.isOpen(), "the other admin's stream stays").to.equal(true);
        } finally {
          live.destroy();
          other.destroy();
          await db.ssoConfig.delete({ where: { organizationId: o } });
        }
      });
    });

    it('the last break-glass user cannot be demoted, disabled or deleted while local passwords are off', async () => {
      const o = await org();
      await configure(o);
      const bg = await person(o, 'org_admin', { breakGlass: true });
      // Another org admin, so the last-org-admin rule is not what refuses.
      const a2 = await person(o, 'org_admin');
      const a2Key = await keyOf(o, a2.id);
      // And a third, so a2 is never the last org admin either.
      await person(o, 'org_admin');
      const isLastBreakGlass = (err: Error) => {
        expect(err).to.be.instanceOf(LastAdminError);
        expect(err.message).to.match(/break-glass/);
      };

      isLastBreakGlass(await rejection(users.changeRole(o, bg.id, 'engineer')));
      isLastBreakGlass(await rejection(users.setStatus(bg.id, 'disabled')));
      isLastBreakGlass(await rejection(users.removeMembership(o, bg.id)));
      isLastBreakGlass(await rejection(users.setBreakGlass(o, bg.id, false, adminOf(o, a2.id))));
      // Through the routes: 409 with the reason.
      await request(server)
        .patch(`${V1}/members/${bg.id}`)
        .set(asKey(a2Key))
        .send({ role: 'viewer' })
        .expect(409);
      await request(server).delete(`${V1}/members/${bg.id}`).set(asKey(a2Key)).expect(409);
      const res = await request(server)
        .put(`${V1}/users/${bg.id}/break-glass`)
        .set(asKey(a2Key))
        .send({ value: false })
        .expect(409);
      expect(res.body.error).to.match(/break-glass/);
      const m = await db.membership.findUnique({
        where: { userId_organizationId: { userId: bg.id, organizationId: o } },
      });
      expect(m).to.include({ role: 'org_admin', breakGlass: true });
      expect((await db.user.findUnique({ where: { id: bg.id } })).status).to.equal('active');

      // With a second break-glass admin the first may go.
      await users.setBreakGlass(o, a2.id, true, adminOf(o, bg.id));
      await users.changeRole(o, bg.id, 'engineer');
      // A demoted break-glass engineer is not a break-glass admin: a2 is now the last one.
      isLastBreakGlass(await rejection(users.setStatus(a2.id, 'disabled')));

      // With local passwords allowed the rule does not apply.
      await db.ssoConfig.update({ where: { organizationId: o }, data: { localPasswords: true } });
      await users.setBreakGlass(o, a2.id, false, adminOf(o, a2.id));
    });

    it('PUT /users/:userId/break-glass is for org admins of the organisation only', async () => {
      const o = await org();
      const admin = await person(o, 'org_admin');
      const adminKey = await keyOf(o, admin.id);
      const eng = await person(o, 'engineer');
      const engKey = await keyOf(o, eng.id);
      const noPassword = await person(o, 'viewer', { password: false });
      const elsewhere = await org('elsewhere');
      const stranger = await person(elsewhere, 'viewer');
      const put = (key: string, userId: string, body: object) =>
        request(server).put(`${V1}/users/${userId}/break-glass`).set(asKey(key)).send(body);

      await put(engKey, eng.id, { value: true }).expect(403);
      await put(adminKey, eng.id, { value: 'yes' }).expect(400);
      await put(adminKey, stranger.id, { value: true }).expect(404);
      await put(adminKey, noPassword.id, { value: true }).expect(409);
      const ok = await put(adminKey, eng.id, { value: true }).expect(200);
      expect(ok.body.member).to.include({ id: eng.id, breakGlass: true });
      const listed = await request(server).get(`${V1}/members`).set(asKey(adminKey)).expect(200);
      expect(listed.body.members.find((x: any) => x.id === eng.id).breakGlass).to.equal(true);
      const audit = await db.auditEvent.findMany({
        where: { organizationId: o, action: 'member.break_glass', targetId: eng.id },
      });
      expect(audit.map((e: any) => e.detail)).to.deep.equal([{ value: true }]);
      await put(adminKey, eng.id, { value: false }).expect(200);
      expect(
        (
          await db.membership.findUnique({
            where: { userId_organizationId: { userId: eng.id, organizationId: o } },
          })
        ).breakGlass,
      ).to.equal(false);
    });

    it('an invitation is refused sso_only when local passwords are off, and nothing is made', async () => {
      const o = await org();
      await configure(o);
      const admin = await person(o, 'org_admin', { breakGlass: true });
      const adminKey = await keyOf(o, admin.id);
      const email = `invitee${++n}@example.com`;
      // Without deliver: 'link' the Hub would email the link (and fail on the dead SMTP port with
      // a 500): the 409 says no mail was attempted.
      const res = await request(server)
        .post(`${V1}/members/invite`)
        .set(asKey(adminKey))
        .send({ email, role: 'engineer' })
        .expect(409);
      expect(res.body.error).to.equal('sso_only');
      expect(res.body.message).to.match(/app role in Entra/);
      expect(await db.user.findUnique({ where: { email } })).to.equal(null);
      // An existing account (of another organisation) is refused the same, with no token.
      const elsewhere = await org('elsewhere');
      const other = await person(elsewhere, 'viewer');
      const before = await db.auditEvent.count({ where: { action: 'member.invite' } });
      await request(server)
        .post(`${V1}/members/invite`)
        .set(asKey(adminKey))
        .send({ email: other.email, role: 'viewer', deliver: 'link' })
        .expect(409);
      expect(await db.userToken.count({ where: { userId: other.id } })).to.equal(0);
      expect(await db.auditEvent.count({ where: { action: 'member.invite' } })).to.equal(before);
      const err = await rejection(
        tokens.createInvite(o, `svc${++n}@example.com`, 'viewer', admin.id),
      );
      expect((err as any).code).to.equal('sso_only');
    });

    it('invitations still work when SSO is off or local passwords are allowed', async () => {
      for (const over of [null, { enabled: false }, { localPasswords: true }]) {
        const o = await org();
        if (over) await configure(o, over);
        const admin = await person(o, 'org_admin');
        const email = `ok${++n}@example.com`;
        const res = await request(server)
          .post(`${V1}/members/invite`)
          .set(asKey(await keyOf(o, admin.id)))
          .send({ email, role: 'engineer', deliver: 'link' })
          .expect(200);
        const token = res.body.url.split('/').pop();
        await request(server)
          .post(`${V1}/auth/accept-invite`)
          .send({ token, password: 'invitee chosen password' })
          .expect(200);
        const user = await db.user.findUnique({ where: { email } });
        expect(user.passwordHash).to.be.a('string');
      }
    });

    it('an invitation made before local passwords went off sets no password', async () => {
      const o = await org();
      await configure(o, { localPasswords: true });
      const admin = await person(o, 'org_admin', { breakGlass: true });
      const email = `early${++n}@example.com`;
      const link = await tokens.createInvite(o, email, 'engineer', admin.id);
      const token = link.url.split('/').pop();
      await db.ssoConfig.update({ where: { organizationId: o }, data: { localPasswords: false } });
      await request(server).post(`${V1}/auth/token`).send({ token }).expect(404);
      const accept = await request(server)
        .post(`${V1}/auth/accept-invite`)
        .send({ token, password: 'invitee chosen password' })
        .expect(404);
      expect(accept.headers['set-cookie']).to.equal(undefined);
      const user = await db.user.findUnique({ where: { email } });
      expect(user.passwordHash).to.equal(null);
      expect(await db.userSession.count({ where: { userId: user.id } })).to.equal(0);
    });

    it('API keys, service accounts and the bootstrap key are unaffected', async () => {
      const o = await org();
      await configure(o);
      await person(o, 'org_admin', { breakGlass: true });
      const u = await person(o, 'engineer');
      await login(u.email).expect(401);
      const userKey = await keyOf(o, u.id);
      await request(server).get(`${V1}/me`).set(asKey(userKey)).expect(200);
      const account = await users.createServiceAccount(o, 'ci', 'engineer', u.id);
      const accountKey = (
        await keys.create({
          orgId: o,
          owner: { type: 'service_account', id: account.id },
          name: 's',
          scopes: 'all',
        })
      ).key;
      await request(server).get(`${V1}/me`).set(asKey(accountKey)).expect(200);
      await request(server).get(`${V1}/me`).set(asKey(BOOTSTRAP)).expect(200);
      await request(server).get(`${V1}/me`).set('Authorization', `Bearer ${userKey}`).expect(200);
    });

    describe('the break-glass invariant under concurrency', () => {
      const ssoConfig = (client: any = db) =>
        new SsoConfigService(
          client,
          secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any),
          'https://hub.example.com',
          undefined,
          undefined,
          base,
        );

      /** Backends a racer's transaction ran on: the only lock waiters the barrier counts. */
      const racerPids = new Set<number>();
      /**
       * The racers' database. Their transactions wait at the barrier, so they get longer than
       * Prisma's 5 s interactive default, and each first records the backend it runs on.
       */
      const racerDb = (): any =>
        new Proxy(db, {
          get(target, prop) {
            if (prop === '$transaction') {
              return (fn: any, opts?: any) => {
                if (typeof fn !== 'function') return target.$transaction(fn, opts);
                return target.$transaction(
                  async (tx: any) => {
                    const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
                    racerPids.add(Number(pid));
                    return fn(tx);
                  },
                  { maxWait: 30_000, timeout: 30_000, ...opts },
                );
              };
            }
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      const racing = () => new UserService(racerDb());

      /**
       * Holds the organisation's row lock (the lock every break-glass decision takes), starts the
       * racers, waits until `waiters` of the racers' own backends are blocked on a lock in
       * Postgres (other suites' lock waiters do not count), then lets them go: both are past their
       * unlocked reads before either decides, whatever the timing.
       */
      async function race(orgId: string, waiters: number, racers: Array<() => Promise<unknown>>) {
        racerPids.clear();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let held!: () => void;
        const holding = new Promise<void>((r) => (held = r));
        const holder = db.$transaction(
          async (tx: any) => {
            await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
            held();
            await gate;
          },
          { timeout: 30_000 },
        );
        await holding;
        const finished: Array<PromiseSettledResult<unknown>> = [];
        const running = racers.map((run) => run());
        for (const p of running) {
          p.then(
            (value) => void finished.push({ status: 'fulfilled', value }),
            (reason) => void finished.push({ status: 'rejected', reason }),
          );
        }
        const settled = Promise.allSettled(running);
        try {
          const deadline = Date.now() + 10_000;
          for (;;) {
            const pids = [...racerPids];
            const [{ n }] = await db.$queryRaw`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE pid = ANY(${pids}::int[]) AND wait_event_type = 'Lock'`;
            if (n >= waiters) break;
            // A racer that ended before the barrier never raced: say why, not "timed out".
            if (finished.length > 0) {
              const first = finished[0];
              throw new Error(
                `a racer finished before reaching the lock: ${
                  first.status === 'rejected' ? String(first.reason) : 'fulfilled'
                }`,
              );
            }
            if (Date.now() > deadline) {
              throw new Error(`only ${n} of ${waiters} racers reached a lock`);
            }
            await new Promise((r) => setTimeout(r, 20));
          }
        } finally {
          release();
          await holder;
        }
        return settled;
      }

      const usableBreakGlass = (orgId: string) =>
        db.membership.count({
          where: {
            organizationId: orgId,
            breakGlass: true,
            role: 'org_admin',
            user: { status: 'active', passwordHash: { not: null } },
          },
        });

      /** Local passwords off with two break-glass admins and a third, ordinary org admin. */
      async function twoBreakGlass() {
        const o = await org();
        await configure(o);
        const bg1 = await person(o, 'org_admin', { breakGlass: true });
        const bg2 = await person(o, 'org_admin', { breakGlass: true });
        await person(o, 'org_admin');
        return { o, bg1, bg2 };
      }

      const outcome = (results: PromiseSettledResult<unknown>[]) => {
        expect(results.map((r) => r.status).sort()).to.deep.equal(['fulfilled', 'rejected']);
        const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        return lost.reason as Error;
      };

      it('two break-glass admins demoted at once: exactly one succeeds', async () => {
        const { o, bg1, bg2 } = await twoBreakGlass();
        const results = await race(o, 2, [
          () => racing().changeRole(o, bg1.id, 'engineer'),
          () => racing().changeRole(o, bg2.id, 'engineer'),
        ]);
        const lost = outcome(results);
        expect(lost).to.be.instanceOf(LastAdminError);
        expect(lost.message).to.match(/break-glass/);
        expect(await usableBreakGlass(o)).to.equal(1);
      });

      it('two break-glass admins disabled at once: exactly one succeeds', async () => {
        const { o, bg1, bg2 } = await twoBreakGlass();
        // The first holds the platform-admin lock while it waits on the organisation; the second
        // waits on the platform-admin lock: two waiters.
        const results = await race(o, 2, [
          () => racing().setStatus(bg1.id, 'disabled'),
          () => racing().setStatus(bg2.id, 'disabled'),
        ]);
        const lost = outcome(results);
        expect(lost).to.be.instanceOf(LastAdminError);
        expect(lost.message).to.match(/break-glass/);
        expect(await usableBreakGlass(o)).to.equal(1);
      });

      it('turning local passwords off while the last break-glass admin is demoted never leaves none', async () => {
        for (const attempt of [1, 2]) {
          const o = await org(`save${attempt}`);
          const tenantId = entra.tenantId;
          await db.ssoConfig.deleteMany({ where: { tenantId } });
          await configure(o, { tenantId, localPasswords: true });
          const bg = await person(o, 'org_admin', { breakGlass: true });
          await person(o, 'org_admin');
          const save = () =>
            ssoConfig(racerDb()).save(o, adminOf(o, bg.id), {
              tenantId,
              clientId: FAKE_CLIENT_ID,
              roleMap: ROLE_MAP,
              localPasswords: false,
              sessionMaxMinutes: 60,
              apiKeyMaxDays: 90,
            });
          const demote = () => racing().changeRole(o, bg.id, 'engineer');
          // Both orders of arrival at the lock.
          const results = await race(o, 2, attempt === 1 ? [save, demote] : [demote, save]);
          const settled = results.map((r) => r.status);
          expect(settled).to.include('fulfilled');
          const row = await db.ssoConfig.findUnique({ where: { organizationId: o } });
          expect(row.enabled).to.equal(true);
          if (!row.localPasswords) expect(await usableBreakGlass(o)).to.be.greaterThan(0);
          // Exactly one won; the loser was refused by the rule, not by anything else.
          const lost = outcome(results);
          expect(
            (lost instanceof SsoConfigError && lost.code === 'no_break_glass') ||
              (lost instanceof LastAdminError && /break-glass/.test(lost.message)),
            String(lost),
          ).to.equal(true);
          await db.ssoConfig.delete({ where: { organizationId: o } });
        }
      });

      it('enable refuses not_configured when the settings vanish after the first read', async () => {
        const o = await org();
        await configure(o, { enabled: false });
        await person(o, 'org_admin', { breakGlass: true });
        // The settings row is deleted just before enable's transaction starts.
        const racing = new Proxy(db, {
          get(target, prop) {
            if (prop === '$transaction') {
              return async (fn: any, opts?: any) => {
                await target.ssoConfig.deleteMany({ where: { organizationId: o } });
                return target.$transaction(fn, opts);
              };
            }
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const err = await rejection(ssoConfig(racing).enable(o, adminOf(o, 'x')));
        expect(err).to.be.instanceOf(SsoConfigError);
        expect((err as SsoConfigError).code).to.equal('not_configured');
      });
    });

    describe('SSO-managed users and other organisations', () => {
      /** What org A's Entra admin can make: a global user with org B's victim's address. */
      async function ssoManaged(orgA: string, email: string) {
        const user = await users.createUser({ email });
        await db.userIdentity.create({
          data: {
            userId: user.id,
            organizationId: orgA,
            tenantId: randomUUID(),
            oid: randomUUID(),
          },
        });
        await db.membership.create({
          data: { userId: user.id, organizationId: orgA, role: 'viewer', source: 'sso' },
        });
        return user;
      }

      it('an invitation never attaches to an SSO-managed user of another organisation', async () => {
        const orgA = await org('a');
        const orgB = await org('b');
        const bAdmin = await person(orgB, 'org_admin');
        const bKey = await keyOf(orgB, bAdmin.id);
        const victimEmail = `victim${++n}@b.example.com`;
        const victim = await ssoManaged(orgA, victimEmail);

        const res = await request(server)
          .post(`${V1}/members/invite`)
          .set(asKey(bKey))
          .send({ email: victimEmail, role: 'org_admin', deliver: 'link' })
          .expect(409);
        // Generic: nothing about SSO or another organisation.
        expect(JSON.stringify(res.body)).to.not.match(/sso|entra|identity|organi[sz]ation/i);
        expect(await db.userToken.count({ where: { userId: victim.id } })).to.equal(0);
        expect(
          await db.membership.findUnique({
            where: { userId_organizationId: { userId: victim.id, organizationId: orgB } },
          }),
        ).to.equal(null);
        expect((await db.user.findUnique({ where: { id: victim.id } })).passwordHash).to.equal(
          null,
        );
        // No reset link for them, by an admin or by email.
        await rejection(tokens.createReset(victim.id));
        expect(await resetTokensAfterForgot(victimEmail, victim.id)).to.equal(0);
      });

      it('a link issued before the user became SSO-managed sets no password on them', async () => {
        const orgA = await org('a');
        const orgB = await org('b');
        const bAdmin = await person(orgB, 'org_admin');
        const email = `late${++n}@b.example.com`;
        const invite = await tokens.createInvite(orgB, email, 'org_admin', bAdmin.id);
        const user = await db.user.findUnique({ where: { email } });
        // The address became an SSO user of org A afterwards (a row, as SSO sign-in makes it).
        await db.userIdentity.create({
          data: {
            userId: user.id,
            organizationId: orgA,
            tenantId: randomUUID(),
            oid: randomUUID(),
          },
        });
        const token = invite.url.split('/').pop();
        await request(server)
          .post(`${V1}/auth/accept-invite`)
          .send({ token, password: 'attacker chosen password' })
          .expect(404);
        const reset = await db.userToken.create({
          data: {
            userId: user.id,
            purpose: 'password_reset',
            tokenHash: sha256Hex('x'.repeat(43)),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        expect(reset.id).to.be.a('string');
        await request(server)
          .post(`${V1}/auth/reset-password`)
          .send({ token: 'x'.repeat(43), password: 'attacker chosen password' })
          .expect(404);
        expect((await db.user.findUnique({ where: { id: user.id } })).passwordHash).to.equal(null);
        expect(
          await db.membership.findUnique({
            where: { userId_organizationId: { userId: user.id, organizationId: orgB } },
          }),
        ).to.equal(null);
      });

      it('switching a password session into an SSO organisation caps its expiry', async () => {
        const local = await org('aaa');
        const sso = await org('zzz');
        await configure(sso, { localPasswords: true, sessionMaxMinutes: 60 });
        const u = await person(local, 'engineer');
        await users.addMembership(u.id, sso, 'viewer');
        const res = await login(u.email).expect(200);
        const headers = { Cookie: cookieOf(res), 'X-Xenon-CSRF': res.body.csrfToken };
        const row = await db.userSession.findFirst({ where: { userId: u.id } });
        expect(row.organizationId).to.equal(local);
        expect(row.expiresAt.getTime() - Date.now()).to.be.greaterThan(6 * 24 * 3_600_000);

        await request(server)
          .post(`${V1}/session/organization`)
          .set(headers)
          .send({ orgId: sso })
          .expect(200);
        const capped = await db.userSession.findUnique({ where: { id: row.id } });
        expect(capped.organizationId).to.equal(sso);
        expect(capped.expiresAt.getTime()).to.be.at.most(Date.now() + 60 * 60_000 + 1_000);
        expect(capped.expiresAt.getTime()).to.be.greaterThan(Date.now() + 55 * 60_000);
        // Switching back never lengthens it again.
        await request(server)
          .post(`${V1}/session/organization`)
          .set(headers)
          .send({ orgId: local })
          .expect(200);
        const back = await db.userSession.findUnique({ where: { id: row.id } });
        expect(back.expiresAt.getTime()).to.equal(capped.expiresAt.getTime());
      });
    });
  },
);
