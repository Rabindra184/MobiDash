/**
 * Invitation and password-reset links on the real Hub: creation, the public token endpoints,
 * single use under concurrency, expiry, session revocation on reset. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 *
 * Every request comes from 127.0.0.1 and the token endpoints share one per-address failure
 * limiter (20 failures, then blocked): keep the failures before the last test under that.
 */
import { expect } from 'chai';
import http from 'http';
import request from 'supertest';
import { runAdmin } from '../../src/cli/admin';
import { UserService } from '../../src/auth/UserService';
import { UserTokenService } from '../../src/auth/UserTokenService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { sha256Hex } from '../../src/auth/secrets';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const PUBLIC_URL = 'https://hub.example';
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a brand new passphrase here';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = '/xenon/api/v1/auth';

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Invite and reset links (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let users: UserService;
    let tokens: UserTokenService;
    let server: http.Server;
    let n = 0;

    /** The error a promise rejects with, or undefined. */
    const failure = (p: Promise<unknown>) =>
      p.then(
        () => undefined,
        (e: Error) => e,
      );
    const tokenOf = (url: string) => url.split('/').pop()!;
    const email = (label: string) => `${label}${++n}@example.com`;
    const getToken = (t: string) => request(server).get(`${BASE}/token/${t}`);
    const accept = (token: string, body: Record<string, unknown> = {}) =>
      request(server)
        .post(`${BASE}/accept-invite`)
        .send({ token, ...body });
    const reset = (token: string, password: string) =>
      request(server).post(`${BASE}/reset-password`).send({ token, password });

    async function person(role: string | null = 'engineer') {
      const u = await users.createUser({ email: email('person'), password: PASSWORD });
      if (role) await users.addMembership(u.id, DEFAULT_ORG_ID, role as any);
      return u;
    }

    async function signIn(address: string, password = PASSWORD) {
      const res = await request(server)
        .post(`${BASE}/login`)
        .send({ email: address, password })
        .expect(200);
      return { cookie: (res.headers['set-cookie'] as any)[0].split(';')[0] as string };
    }

    before(async () => {
      testDb = createTestDb('user_tokens_test');
      db = testDb.db;
      users = new UserService(db);
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: null,
        apiKey: 'user-tokens-bootstrap',
        allowedOrigins: [],
        isMultiNode: false,
        devMode: false,
        publicUrl: PUBLIC_URL,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      tokens = (server as any).userTokens;
    });

    after(async () => {
      if (server) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      if (testDb) await testDb.drop();
    });

    describe('invite', () => {
      it('for a new email: shows the invite, then accept creates the user with that role and signs them in', async () => {
        const admin = await person('org_admin');
        const address = email('Newbie');
        const { url, expiresAt } = await tokens.createInvite(
          DEFAULT_ORG_ID,
          address,
          'engineer',
          admin.id,
        );
        expect(url).to.match(/^https:\/\/hub\.example\/xenon\/#\/invite\/[A-Za-z0-9_-]{43}$/);
        expect(expiresAt.getTime() - Date.now()).to.be.closeTo(7 * DAY, 5_000);
        const token = tokenOf(url);
        // Only the hash is stored.
        const row = await db.userToken.findUnique({ where: { tokenHash: sha256Hex(token) } });
        expect(row).to.include({
          purpose: 'invite',
          organizationId: DEFAULT_ORG_ID,
          role: 'engineer',
        });
        expect(await db.userToken.count({ where: { tokenHash: token } })).to.equal(0);

        const shown = await getToken(token).expect(200);
        expect(shown.body).to.deep.equal({
          purpose: 'invite',
          email: address.toLowerCase(),
          organization: { id: DEFAULT_ORG_ID, name: 'Default' },
          needsPassword: true,
        });

        // Not a member and cannot sign in until the invite is accepted.
        await request(server)
          .post(`${BASE}/login`)
          .send({ email: address, password: PASSWORD })
          .expect(401);

        const res = await accept(token, { password: PASSWORD, name: 'Newbie Person' }).expect(200);
        expect(res.body.user.email).to.equal(address.toLowerCase());
        expect(res.body.user.name).to.equal('Newbie Person');
        expect(res.body.organizations).to.deep.equal([
          { id: DEFAULT_ORG_ID, name: 'Default', role: 'engineer' },
        ]);
        expect(res.body.csrfToken).to.match(/^[A-Za-z0-9_-]{43}$/);
        const cookie = (res.headers['set-cookie'] as any)[0] as string;
        expect(cookie).to.match(/^xenon_session=[A-Za-z0-9_-]{43};/);
        expect(cookie).to.include('HttpOnly');
        expect(cookie).to.include('SameSite=Lax');
        expect(cookie).to.include('Path=/;');

        await request(server)
          .get('/xenon/api/reservation')
          .set('Cookie', cookie.split(';')[0])
          .expect(200);
        await signIn(address);
      });

      it('for an existing user: adds the membership, keeps the password and does not sign in', async () => {
        const admin = await person('org_admin');
        const existing = await person(null);
        await db.organization.create({ data: { id: 'org_inv', name: 'Inv', slug: 'inv' } });
        const { url } = await tokens.createInvite('org_inv', existing.email, 'viewer', admin.id);
        const token = tokenOf(url);
        const shown = await getToken(token).expect(200);
        expect(shown.body.needsPassword).to.equal(false);

        // A password in the body is ignored for someone who already has one.
        const res = await accept(token, { password: NEW_PASSWORD }).expect(200);
        expect(res.headers['set-cookie']).to.equal(undefined);
        expect(res.body).to.deep.include({ signInRequired: true });
        expect(res.body.organization).to.deep.equal({ id: 'org_inv', name: 'Inv' });
        const m = await db.membership.findFirst({
          where: { userId: existing.id, organizationId: 'org_inv' },
        });
        expect(m.role).to.equal('viewer');
        await request(server)
          .post(`${BASE}/login`)
          .send({ email: existing.email, password: NEW_PASSWORD })
          .expect(401);
        await signIn(existing.email, PASSWORD);
      });

      it('refuses to invite someone already in the organisation, and an unknown organisation or role', async () => {
        const admin = await person('org_admin');
        const member = await person('viewer');
        const create = (org: string, to: string, role: string) =>
          failure(tokens.createInvite(org, to, role as any, admin.id));
        expect((await create(DEFAULT_ORG_ID, member.email, 'engineer'))?.message).to.match(
          /already a member/,
        );
        expect((await create('org_missing', email('x'), 'viewer'))?.message).to.match(
          /does not exist/,
        );
        expect((await create(DEFAULT_ORG_ID, email('x'), 'platform_admin'))?.message).to.match(
          /Invalid role/,
        );
      });

      it('a token works once', async () => {
        const admin = await person('org_admin');
        const { url } = await tokens.createInvite(
          DEFAULT_ORG_ID,
          email('once'),
          'viewer',
          admin.id,
        );
        const token = tokenOf(url);
        await accept(token, { password: PASSWORD }).expect(200);
        await accept(token, { password: PASSWORD }).expect(404);
        await getToken(token).expect(404);
      });

      it('a weak password answers 400 with the reason and does not consume the token', async () => {
        const admin = await person('org_admin');
        const address = email('weak');
        const { url } = await tokens.createInvite(DEFAULT_ORG_ID, address, 'viewer', admin.id);
        const token = tokenOf(url);
        const weak = await accept(token, { password: 'short' }).expect(400);
        expect(weak.body.error).to.match(/12 characters/);
        await accept(token, {}).expect(400);
        await getToken(token).expect(200);
        await accept(token, { password: PASSWORD }).expect(200);
      });

      it('two simultaneous accepts: exactly one succeeds', async () => {
        const admin = await person('org_admin');
        const address = email('race');
        const { url } = await tokens.createInvite(DEFAULT_ORG_ID, address, 'engineer', admin.id);
        const token = tokenOf(url);
        const results = await Promise.all([
          accept(token, { password: PASSWORD }),
          accept(token, { password: NEW_PASSWORD }),
        ]);
        expect(results.map((r) => r.status).sort()).to.deep.equal([200, 404]);
        const user = await db.user.findUnique({ where: { email: address.toLowerCase() } });
        expect(await db.membership.count({ where: { userId: user.id } })).to.equal(1);
      });

      it('expires after 7 days: refused at 7 days + 1 s', async () => {
        const admin = await person('org_admin');
        let now = Date.now();
        const clocked = new UserTokenService(db, {
          publicUrl: PUBLIC_URL,
          now: () => new Date(now),
        });
        const make = async () =>
          tokenOf(
            (await clocked.createInvite(DEFAULT_ORG_ID, email('exp'), 'viewer', admin.id)).url,
          );
        const early = await make();
        const late = await make();
        now += 7 * DAY - 1_000;
        expect((await clocked.consume(early, 'invite'))?.purpose).to.equal('invite');
        now += 2_000;
        expect(await clocked.consume(late, 'invite')).to.equal(null);
      });

      it('a newer invite for the same email and organisation voids the earlier one', async () => {
        const admin = await person('org_admin');
        const address = email('twice');
        const first = tokenOf(
          (await tokens.createInvite(DEFAULT_ORG_ID, address, 'viewer', admin.id)).url,
        );
        const second = tokenOf(
          (await tokens.createInvite(DEFAULT_ORG_ID, address, 'engineer', admin.id)).url,
        );
        await getToken(first).expect(404);
        await accept(first, { password: PASSWORD }).expect(404);
        await accept(second, { password: PASSWORD }).expect(200);
        const user = await db.user.findUnique({ where: { email: address.toLowerCase() } });
        expect((await db.membership.findFirst({ where: { userId: user.id } })).role).to.equal(
          'engineer',
        );
      });

      it('a reset token is not an invite token and the other way round', async () => {
        const admin = await person('org_admin');
        const r = tokenOf((await tokens.createReset(admin.id)).url);
        await accept(r, { password: PASSWORD }).expect(404);
        const i = tokenOf(
          (await tokens.createInvite(DEFAULT_ORG_ID, email('mix'), 'viewer', admin.id)).url,
        );
        await reset(i, NEW_PASSWORD).expect(404);
        // Neither was consumed by the wrong endpoint.
        await getToken(r).expect(200);
        await getToken(i).expect(200);
      });
    });

    describe('password reset', () => {
      it('sets the password, ends every session of the user and signs nobody in', async () => {
        const u = await person('engineer');
        const a = await signIn(u.email);
        const b = await signIn(u.email);
        const { url, expiresAt } = await tokens.createReset(u.id);
        expect(url).to.match(/^https:\/\/hub\.example\/xenon\/#\/reset\/[A-Za-z0-9_-]{43}$/);
        expect(expiresAt.getTime() - Date.now()).to.be.closeTo(HOUR, 5_000);
        const token = tokenOf(url);
        const shown = await getToken(token).expect(200);
        expect(shown.body).to.deep.equal({
          purpose: 'password_reset',
          email: u.email,
          organization: null,
          needsPassword: false,
        });

        const res = await reset(token, NEW_PASSWORD).expect(200);
        expect(res.headers['set-cookie']).to.equal(undefined);
        await request(server).get('/xenon/api/reservation').set('Cookie', a.cookie).expect(401);
        await request(server).get('/xenon/api/reservation').set('Cookie', b.cookie).expect(401);
        await request(server)
          .post(`${BASE}/login`)
          .send({ email: u.email, password: PASSWORD })
          .expect(401);
        await signIn(u.email, NEW_PASSWORD);
        await reset(token, PASSWORD).expect(404);
      });

      it('a weak password answers 400 and does not consume the token', async () => {
        const u = await person('viewer');
        const token = tokenOf((await tokens.createReset(u.id)).url);
        const weak = await reset(token, 'password1234').expect(400);
        expect(weak.body.error).to.be.a('string');
        await reset(token, NEW_PASSWORD).expect(200);
      });

      it('expires after 1 hour: refused at 1 h + 1 s', async () => {
        const early = await person('viewer');
        const late = await person('viewer');
        let now = Date.now();
        const clocked = new UserTokenService(db, {
          publicUrl: PUBLIC_URL,
          now: () => new Date(now),
        });
        const a = tokenOf((await clocked.createReset(early.id)).url);
        const b = tokenOf((await clocked.createReset(late.id)).url);
        now += HOUR - 1_000;
        expect((await clocked.consume(a, 'password_reset'))?.userId).to.equal(early.id);
        now += 2_000;
        expect(await clocked.consume(b, 'password_reset')).to.equal(null);
      });

      it('a newer reset voids the earlier one', async () => {
        const u = await person('viewer');
        const first = tokenOf((await tokens.createReset(u.id)).url);
        const second = tokenOf((await tokens.createReset(u.id)).url);
        await reset(first, NEW_PASSWORD).expect(404);
        await reset(second, NEW_PASSWORD).expect(200);
      });

      it('does not reset a disabled user', async () => {
        const u = await person('viewer');
        const token = tokenOf((await tokens.createReset(u.id)).url);
        await users.setStatus(u.id, 'disabled');
        await reset(token, NEW_PASSWORD).expect(404);
      });
    });

    describe('GET token', () => {
      it('answers the same 404 for an expired, a used and an unknown token', async () => {
        const u = await person('viewer');
        const expired = tokenOf((await tokens.createReset(u.id)).url);
        await db.userToken.update({
          where: { tokenHash: sha256Hex(expired) },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        });
        const used = tokenOf((await tokens.createReset(u.id)).url);
        await reset(used, NEW_PASSWORD).expect(200);
        const answers = [
          await getToken(expired),
          await getToken(used),
          await getToken('A'.repeat(43)),
        ];
        for (const res of answers) {
          expect(res.status).to.equal(404);
          expect(res.body).to.deep.equal(answers[0].body);
          expect(res.headers['set-cookie']).to.equal(undefined);
        }
      });
    });

    describe('CLI reset-link', () => {
      it('prints one line, the reset URL, built from XENON_PUBLIC_URL', async () => {
        const u = await person('viewer');
        const out = await runAdmin(['reset-link', '--email', u.email.toUpperCase()], db, {
          publicUrl: 'https://cli.example/',
        });
        expect(out).to.match(/^https:\/\/cli\.example\/xenon\/#\/reset\/[A-Za-z0-9_-]{43}$/);
        expect(out).to.not.include('\n');
        await getToken(tokenOf(out)).expect(200);
      });

      it('fails without XENON_PUBLIC_URL, for an unknown email, and without --email', async () => {
        const u = await person('viewer');
        const cli = { publicUrl: 'https://cli.example' };
        expect(
          (await failure(runAdmin(['reset-link', '--email', u.email], db, {})))?.message,
        ).to.match(/XENON_PUBLIC_URL/);
        expect(
          (await failure(runAdmin(['reset-link', '--email', 'nobody@example.com'], db, cli)))
            ?.message,
        ).to.match(/No user/);
        expect((await failure(runAdmin(['reset-link'], db, cli)))?.message).to.match(/--email/);
      });
    });

    // Last: it uses up the per-address failure allowance.
    describe('rate limiting', () => {
      it('answers 429 with Retry-After once an address has failed too often', async () => {
        let blocked: request.Response | undefined;
        for (let i = 0; i < 40 && !blocked; i++) {
          const res = await getToken(`${i}`.padStart(43, 'B'));
          if (res.status === 429) blocked = res;
          else expect(res.status).to.equal(404);
        }
        expect(blocked, 'a 429 within 40 bad tokens').to.not.equal(undefined);
        expect(Number(blocked!.headers['retry-after'])).to.be.at.least(1);
        await reset('x', NEW_PASSWORD).expect(429);
      });
    });
  },
);
