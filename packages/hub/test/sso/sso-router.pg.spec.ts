/** The SSO routes on the real Hub, against a real Postgres and a fake Entra. */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import request from 'supertest';
import { secretsFromEnv } from '../../src/ai/secrets';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { SlidingWindowLimiter } from '../../src/auth/SlidingWindowLimiter';
import { UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { FAKE_CLIENT_ID, FakeEntra } from '../support/FakeEntra';
import { openEvents, settle, within } from '../support/eventsStream';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';
const SECRET_KEY = 'z'.repeat(40);
const CLIENT_SECRET = 'fake-client-secret-value-9876';
const PASSWORD = 'sso router test password';
const CODE = 'auth-code-from-entra-xyz';
const ROLE_MAP = {
  'Xenon.Admin': 'org_admin',
  'Xenon.Engineer': 'engineer',
  'Xenon.Viewer': 'viewer',
} as const;

(TEST_DATABASE_URL ? describe : describe.skip)('SSO routes (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let entra: FakeEntra;
  let base: string;
  let users: UserService;
  let server: http.Server;
  const servers: http.Server[] = [];
  let savedSecretsKey: string | undefined;
  let n = 0;

  async function boot(
    limiter: LoginRateLimiter,
    ssoLimiter?: LoginRateLimiter,
    publicUrl = 'http://localhost:4723',
    ssoStartWindow?: SlidingWindowLimiter,
    nodeToken: string | null = null,
  ): Promise<http.Server> {
    const s = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken,
      apiKey: 'sso-router-bootstrap',
      allowedOrigins: [],
      isMultiNode: nodeToken !== null,
      devMode: false,
      publicUrl,
      loginLimiter: limiter,
      ssoLimiter,
      ssoStartWindow,
      ssoAuthorityBase: base,
    });
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    servers.push(s);
    return s;
  }

  async function org(label = 'org') {
    const id = `${label}_${++n}_${randomUUID().slice(0, 6)}`;
    const slug = `s-${id}`.replace(/_/g, '-');
    await db.organization.create({ data: { id, name: `Org ${id}`, slug } });
    return { id, slug };
  }

  async function configure(orgId: string, over: Record<string, unknown> = {}) {
    const secrets = secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any);
    await db.ssoConfig.create({
      data: {
        organizationId: orgId,
        tenantId: entra.tenantId,
        clientId: FAKE_CLIENT_ID,
        clientSecretEnc: secrets.seal(CLIENT_SECRET, orgId),
        clientSecretHint: '9876',
        roleMap: ROLE_MAP,
        enabled: true,
        sessionMaxMinutes: 60,
        testedAt: new Date(),
        ...over,
      },
    });
  }

  async function signedIn(orgId: string, role: 'org_admin' | 'engineer' | 'viewer') {
    const email = `p${++n}-${randomUUID().slice(0, 6)}@example.com`;
    const u = await users.createUser({ email, name: `P${n}`, password: PASSWORD });
    await users.addMembership(u.id, orgId, role);
    const res = await request(server)
      .post(`${V1}/auth/login`)
      .send({ email, password: PASSWORD })
      .expect(200);
    return {
      cookie: (res.headers['set-cookie'] as any)[0].split(';')[0] as string,
      csrf: res.body.csrfToken as string,
    };
  }
  const withSession = (s: { cookie: string; csrf: string }) => ({
    Cookie: s.cookie,
    'X-Xenon-CSRF': s.csrf,
  });

  const cookiesOf = (res: request.Response): string[] =>
    ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).map(String);

  before(async () => {
    savedSecretsKey = process.env.XENON_SECRETS_KEY;
    process.env.XENON_SECRETS_KEY = SECRET_KEY;
    testDb = createTestDb('sso_router_test');
    db = testDb.db;
    users = new UserService(db);
    entra = new FakeEntra();
    entra.clientSecret = CLIENT_SECRET;
    base = (await entra.start()).baseUrl;
    server = await boot(new LoginRateLimiter({ emailLimit: 1000 }));
  });

  // The tenant is unique across organisations and the fake has one, so each test starts clean.
  beforeEach(async () => {
    await db.ssoLoginState.deleteMany({});
    await db.ssoConfig.deleteMany({});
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

  describe('public routes', () => {
    it('start and callback work without a principal and without CSRF header', async () => {
      const o = await org();
      await configure(o.id);
      const start = await request(server).get(`${V1}/auth/sso/start`).query({ org: o.slug });
      expect(start.status).to.equal(302);
      const target = new URL(start.headers.location);
      expect(target.origin).to.equal(base);
      const state = target.searchParams.get('state')!;
      const binding = cookiesOf(start)
        .find((c) => c.startsWith('xenon_sso_bind='))!
        .split(';')[0];

      entra.nextIdToken = await entra.issue({
        nonce: target.searchParams.get('nonce')!,
        oid: randomUUID(),
        email: `new.${randomUUID().slice(0, 6)}@contoso.com`,
        name: 'New Person',
        roles: ['Xenon.Engineer'],
      });
      const cb = await request(server)
        .get(`${V1}/auth/sso/callback`)
        .query({ state, code: entra.authorize(start.headers.location) })
        .set('Cookie', binding);
      expect(cb.status).to.equal(302);
      expect(cb.headers.location).to.equal('/xenon/');
      const session = cookiesOf(cb).find((c) => c.startsWith('xenon_session='))!;
      expect(session)
        .to.match(/HttpOnly/i)
        .and.match(/SameSite=Lax/i)
        .and.match(/Path=\//);
      // The cookie works: it is a real session of the organisation.
      const me = await request(server)
        .get(`${V1}/me`)
        .set('Cookie', session.split(';')[0])
        .expect(200);
      expect(me.body.organization.id).to.equal(o.id);
      expect(me.body.role).to.equal('engineer');
      // Spent: the binding cookie is cleared.
      expect(cookiesOf(cb).some((c) => /^xenon_sso_bind=;/.test(c))).to.equal(true);
    });

    it('callback sets the session cookie Secure when the public URL is https', async () => {
      const o = await org();
      await configure(o.id);
      // Trust proxy is off and no X-Forwarded-Proto arrives: the public URL alone decides.
      const https = await boot(
        new LoginRateLimiter({ emailLimit: 1000 }),
        undefined,
        'https://hub.example.com',
      );
      const start = await request(https).get(`${V1}/auth/sso/start`).query({ org: o.slug });
      const bindCookie = cookiesOf(start).find((c) => c.startsWith('xenon_sso_bind='))!;
      expect(bindCookie).to.match(/;\s*Secure/i);
      const target = new URL(start.headers.location);
      entra.nextIdToken = await entra.issue({
        nonce: target.searchParams.get('nonce')!,
        oid: randomUUID(),
        email: `sec.${randomUUID().slice(0, 6)}@contoso.com`,
        name: 'Secure Person',
        roles: ['Xenon.Engineer'],
      });
      const cb = await request(https)
        .get(`${V1}/auth/sso/callback`)
        .query({
          state: target.searchParams.get('state')!,
          code: entra.authorize(start.headers.location),
        })
        .set('Cookie', bindCookie.split(';')[0]);
      expect(cb.status).to.equal(302);
      const session = cookiesOf(cb).find((c) => c.startsWith('xenon_session='))!;
      expect(session).to.match(/;\s*Secure/i);
      expect(cookiesOf(cb).find((c) => /^xenon_sso_bind=;/.test(c))).to.match(/;\s*Secure/i);
    });

    it('the binding cookie is HttpOnly and SameSite=Lax', async () => {
      const o = await org();
      await configure(o.id);
      const start = await request(server).get(`${V1}/auth/sso/start`).query({ org: o.slug });
      const c = cookiesOf(start).find((x) => x.startsWith('xenon_sso_bind='))!;
      expect(c)
        .to.match(/HttpOnly/i)
        .and.match(/SameSite=Lax/i)
        .and.match(/Max-Age=600/);
    });

    it('callback with a denied reason redirects to the denied page without setting any session cookie', async () => {
      const o = await org();
      await configure(o.id);
      const cb = await request(server)
        .get(`${V1}/auth/sso/callback`)
        .query({ state: 'nope', code: CODE });
      expect(cb.status).to.equal(302);
      expect(cb.headers.location).to.equal('/xenon/#/sso-denied?reason=bad_state');
      expect(cookiesOf(cb).some((c) => c.startsWith('xenon_session='))).to.equal(false);
      const cancelled = await request(server)
        .get(`${V1}/auth/sso/callback`)
        .query({ error: 'access_denied', error_description: 'AADSTS50105 secret words' });
      expect(cancelled.headers.location).to.equal('/xenon/#/sso-denied?reason=cancelled');
    });

    it('unknown slug and SSO-off org give the same response', async () => {
      const off = await org();
      await configure(off.id, { enabled: false });
      const a = await request(server).get(`${V1}/auth/sso/options`).query({ org: off.slug });
      const b = await request(server).get(`${V1}/auth/sso/options`).query({ org: 'no-such-org' });
      expect([a.status, a.body]).to.deep.equal([200, { enabled: false }]);
      expect([b.status, b.body]).to.deep.equal([a.status, a.body]);
      const sa = await request(server).get(`${V1}/auth/sso/start`).query({ org: off.slug });
      const sb = await request(server).get(`${V1}/auth/sso/start`).query({ org: 'no-such-org' });
      expect([sa.status, sa.headers.location]).to.deep.equal([
        302,
        '/xenon/#/sso-denied?reason=unavailable',
      ]);
      expect([sb.status, sb.headers.location]).to.deep.equal([sa.status, sa.headers.location]);
      expect(cookiesOf(sa)).to.deep.equal([]);
      expect(cookiesOf(sb)).to.deep.equal([]);
    });

    it('options says enabled for an organisation with SSO on', async () => {
      const o = await org();
      await configure(o.id);
      const res = await request(server).get(`${V1}/auth/sso/options`).query({ org: o.slug });
      expect(res.body).to.deep.equal({ enabled: true });
    });

    // A frozen clock: the limiter's 1 s delay never ends mid-test.
    const limited = async (emailLimit = 5) => {
      const limiter = new LoginRateLimiter({ emailLimit, now: () => 1_000_000 });
      const s = await boot(new LoginRateLimiter({ emailLimit: 1000 }), limiter);
      return s;
    };

    const LIMITED = '/xenon/#/sso-denied?reason=unavailable';
    const expectLimited = (res: request.Response) => {
      // A navigation: the denied page, not a JSON 429 the browser would show raw.
      expect(res.status).to.equal(302);
      expect(res.headers.location).to.equal(LIMITED);
      expect(res.headers['retry-after']).to.match(/^\d+$/);
    };

    /** One whole sign-in through the routes of `s`; returns where the callback sent the browser. */
    const fullSignIn = async (s: http.Server, slug: string) => {
      const start = await request(s).get(`${V1}/auth/sso/start`).query({ org: slug });
      expect(start.status).to.equal(302);
      const target = new URL(start.headers.location);
      expect(target.origin).to.equal(base);
      const binding = cookiesOf(start)
        .find((c) => c.startsWith('xenon_sso_bind='))!
        .split(';')[0];
      entra.nextIdToken = await entra.issue({
        nonce: target.searchParams.get('nonce')!,
        oid: randomUUID(),
        email: `ok.${randomUUID().slice(0, 6)}@contoso.com`,
        name: 'Ok',
        roles: ['Xenon.Engineer'],
      });
      const cb = await request(s)
        .get(`${V1}/auth/sso/callback`)
        .query({
          state: target.searchParams.get('state')!,
          code: entra.authorize(start.headers.location),
        })
        .set('Cookie', binding);
      return cb.headers.location as string;
    };

    it('25 people signing in from one address are never limited', async () => {
      const o = await org();
      await configure(o.id);
      // The limiters a Hub has by default: an office behind one egress address.
      const s = await boot(new LoginRateLimiter({ emailLimit: 1000 }));
      for (let i = 0; i < 25; i++)
        expect(await fullSignIn(s, o.slug), `#${i + 1}`).to.equal('/xenon/');
    });

    it('starts are bounded per address: the 61st within a minute is limited', async () => {
      const o = await org();
      await configure(o.id);
      let now = 5_000_000;
      const s = await boot(
        new LoginRateLimiter({ emailLimit: 1000 }),
        undefined,
        undefined,
        new SlidingWindowLimiter({ limit: 60, windowMs: 60_000, now: () => now }),
      );
      for (let i = 0; i < 60; i++) {
        const res = await request(s).get(`${V1}/auth/sso/start`).query({ org: o.slug });
        expect(new URL(res.headers.location).origin, `#${i + 1}`).to.equal(base);
      }
      expectLimited(await request(s).get(`${V1}/auth/sso/start`).query({ org: o.slug }));
      // A minute later the address may start again.
      now += 60_001;
      const later = await request(s).get(`${V1}/auth/sso/start`).query({ org: o.slug });
      expect(new URL(later.headers.location).origin).to.equal(base);
    });

    it('successful starts never count toward the failure limiter', async () => {
      const o = await org();
      await configure(o.id);
      const s = await limited();
      for (let i = 0; i < 12; i++) expect(await fullSignIn(s, o.slug)).to.equal('/xenon/');
    });

    it('starts for an unknown or SSO-off organisation are probes and trip the limiter', async () => {
      const off = await org();
      await configure(off.id, { enabled: false });
      const s = await limited();
      for (let i = 0; i < 5; i++) {
        const slug = i % 2 ? off.slug : 'no-such-org';
        const res = await request(s).get(`${V1}/auth/sso/start`).query({ org: slug });
        expect(res.headers.location).to.equal('/xenon/#/sso-denied?reason=unavailable');
        expect(res.headers['retry-after']).to.equal(undefined);
      }
      expectLimited(await request(s).get(`${V1}/auth/sso/start`).query({ org: 'no-such-org' }));
      // The callback is behind the same gate.
      expectLimited(await request(s).get(`${V1}/auth/sso/callback`).query({ state: 'x' }));
    });

    it("the Hub's own non-https public URL is not probing: starts are never limited by it", async () => {
      const o = await org();
      await configure(o.id);
      const limiter = new LoginRateLimiter({ emailLimit: 5, now: () => 1_000_000 });
      const s = await boot(new LoginRateLimiter({ emailLimit: 1000 }), limiter, 'http://hub.corp');
      for (let i = 0; i < 12; i++) {
        const res = await request(s).get(`${V1}/auth/sso/start`).query({ org: o.slug });
        expect(res.headers.location, `#${i + 1}`).to.equal(LIMITED);
        expect(res.headers['retry-after'], `#${i + 1}`).to.equal(undefined);
      }
    });

    it('probing callbacks (a state nobody started) trip the limiter', async () => {
      const s = await limited();
      for (let i = 0; i < 5; i++) {
        const res = await request(s).get(`${V1}/auth/sso/callback`).query({ state: 'x' });
        expect(res.headers.location).to.equal('/xenon/#/sso-denied?reason=bad_state');
      }
      expectLimited(await request(s).get(`${V1}/auth/sso/callback`).query({ state: 'x' }));
    });

    it('user-caused denials never trip the limiter', async () => {
      const s = await limited();
      for (let i = 0; i < 30; i++) {
        const res = await request(s)
          .get(`${V1}/auth/sso/callback`)
          .query({ error: 'access_denied' });
        expect(res.status).to.equal(302);
        expect(res.headers.location).to.equal('/xenon/#/sso-denied?reason=cancelled');
      }
    });

    it('password sign-in from the same address is unaffected by SSO denials', async () => {
      const o = await org();
      const person = await signedIn(o.id, 'engineer');
      for (let i = 0; i < 4; i++) {
        await request(server).get(`${V1}/auth/sso/callback`).query({ state: 'x' }).expect(302);
      }
      await request(server).get(`${V1}/me`).set('Cookie', person.cookie).expect(200);
      await signedIn(o.id, 'viewer');
    });
  });

  describe('config routes', () => {
    it('config routes need sso:manage (viewer and engineer get 403)', async () => {
      const o = await org();
      const viewer = withSession(await signedIn(o.id, 'viewer'));
      const engineer = withSession(await signedIn(o.id, 'engineer'));
      for (const h of [viewer, engineer]) {
        await request(server).get(`${V1}/auth/sso/config`).set(h).expect(403);
        await request(server).put(`${V1}/auth/sso/config`).set(h).send({}).expect(403);
        await request(server).post(`${V1}/auth/sso/config/enable`).set(h).send({}).expect(403);
        await request(server).post(`${V1}/auth/sso/config/disable`).set(h).send({}).expect(403);
        await request(server).post(`${V1}/auth/sso/config/test`).set(h).send({}).expect(403);
      }
      await request(server).get(`${V1}/auth/sso/config`).expect(401);
    });

    it('a missing config is 404, and a saved one is returned without its secret', async () => {
      const o = await org();
      const admin = withSession(await signedIn(o.id, 'org_admin'));
      const missing = await request(server).get(`${V1}/auth/sso/config`).set(admin).expect(404);
      // Before the first save the page still needs the address to register in Entra.
      const CALLBACK = 'http://localhost:4723/xenon/api/v1/auth/sso/callback';
      expect(missing.body).to.deep.equal({ error: 'not_configured', redirectUri: CALLBACK });

      const put = await request(server).put(`${V1}/auth/sso/config`).set(admin).send({
        tenantId: entra.tenantId,
        clientId: FAKE_CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        roleMap: ROLE_MAP,
        localPasswords: true,
        sessionMaxMinutes: 60,
        apiKeyMaxDays: 30,
      });
      expect(put.status, JSON.stringify(put.body)).to.equal(200);
      const got = await request(server).get(`${V1}/auth/sso/config`).set(admin).expect(200);
      for (const res of [put, got]) {
        expect(JSON.stringify(res.body)).to.not.contain(CLIENT_SECRET);
        expect(res.body).to.not.have.property('clientSecret');
        expect(res.body).to.not.have.property('clientSecretEnc');
        expect(res.body.clientSecretHint).to.equal('9876');
        // Built from XENON_PUBLIC_URL, never from the address the request came in on.
        expect(res.body.redirectUri).to.equal(CALLBACK);
      }
      // Enabling before a test sign-in is refused.
      const en = await request(server).post(`${V1}/auth/sso/config/enable`).set(admin).send({});
      expect([en.status, en.body.error]).to.deep.equal([409, 'not_tested']);
      const bad = await request(server)
        .put(`${V1}/auth/sso/config`)
        .set(admin)
        .send({ tenantId: 'nope' });
      expect(bad.status).to.equal(400);
    });

    it("another organisation's config is invisible (404)", async () => {
      const a = await org('a');
      const b = await org('b');
      await configure(a.id);
      const adminB = withSession(await signedIn(b.id, 'org_admin'));
      await request(server).get(`${V1}/auth/sso/config`).set(adminB).expect(404);
      await request(server).post(`${V1}/auth/sso/config/enable`).set(adminB).send({}).expect(404);
      await request(server).post(`${V1}/auth/sso/config/disable`).set(adminB).send({}).expect(404);
      expect(await db.ssoConfig.count({ where: { organizationId: a.id, enabled: true } })).to.equal(
        1,
      );
    });

    it('test returns the Entra address and sets the binding cookie, for a browser session only', async () => {
      const o = await org();
      await configure(o.id, { enabled: false, testedAt: null });
      const admin = await signedIn(o.id, 'org_admin');
      const res = await request(server)
        .post(`${V1}/auth/sso/config/test`)
        .set(withSession(admin))
        .send({});
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(new URL(res.body.redirectUrl).origin).to.equal(base);
      expect(cookiesOf(res).some((c) => c.startsWith('xenon_sso_bind='))).to.equal(true);
    });
  });

  describe('live connections', () => {
    // The events stream is on the v1 path, which a multi-node Hub with a Node token mounts.
    let hub: http.Server;
    before(async () => {
      hub = await boot(
        new LoginRateLimiter({ emailLimit: 1000 }),
        undefined,
        undefined,
        undefined,
        'enroll-me',
      );
    });

    /** A whole Entra sign-in as `oid` with `roles`; the session cookie, or null when denied. */
    async function entraSignIn(slug: string, oid: string, roles: string[], email: string) {
      const start = await request(hub).get(`${V1}/auth/sso/start`).query({ org: slug });
      const target = new URL(start.headers.location);
      const binding = cookiesOf(start)
        .find((c) => c.startsWith('xenon_sso_bind='))!
        .split(';')[0];
      entra.nextIdToken = await entra.issue({
        nonce: target.searchParams.get('nonce')!,
        oid,
        email,
        name: 'Person',
        roles,
      });
      const cb = await request(hub)
        .get(`${V1}/auth/sso/callback`)
        .query({
          state: target.searchParams.get('state')!,
          code: entra.authorize(start.headers.location),
        })
        .set('Cookie', binding);
      const session = cookiesOf(cb).find((c) => c.startsWith('xenon_session='));
      return session ? session.split(';')[0] : null;
    }

    it('a role removed in Entra closes their event streams in that organisation at once', async () => {
      const o = await org();
      await configure(o.id);
      const oid = randomUUID();
      const email = `gone.${randomUUID().slice(0, 6)}@contoso.com`;
      const cookie = await entraSignIn(o.slug, oid, ['Xenon.Engineer'], email);
      expect(cookie).to.not.equal(null);
      const bystander = await signedIn(o.id, 'engineer');
      // The same person in a second organisation, by a local membership, with a key there.
      const userId = (await db.userIdentity.findFirst({ where: { oid } })).userId as string;
      const elsewhere = await org('elsewhere');
      await users.addMembership(userId, elsewhere.id, 'engineer');
      const keys = new ApiKeyService(db);
      const keyIn = async (orgId: string) =>
        (
          await keys.create({
            orgId,
            owner: { type: 'user', id: userId },
            name: 'k',
            scopes: 'all',
          })
        ).key;
      const removedKey = await keyIn(o.id);
      const elsewhereKey = await keyIn(elsewhere.id);
      const addr = hub.address() as import('net').AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const live = await openEvents(baseUrl, { Cookie: cookie! }, hub);
      const keyLive = await openEvents(baseUrl, { 'X-Xenon-API-Key': removedKey }, hub);
      const elsewhereLive = await openEvents(baseUrl, { 'X-Xenon-API-Key': elsewhereKey }, hub);
      const other = await openEvents(baseUrl, { Cookie: bystander.cookie }, hub);
      try {
        const started = Date.now();
        expect(await entraSignIn(o.slug, oid, [], email)).to.equal(null);
        expect(await within(live.closed, 2_000), 'their stream closed').to.equal(true);
        expect(await within(keyLive.closed, 2_000), 'their key stream there closed').to.equal(true);
        expect(Date.now() - started).to.be.below(2_000);
        expect(await live.closed).to.equal('no longer allowed to watch');
        expect(await keyLive.closed).to.equal('no longer allowed to watch');
        // Their key there no longer resolves: closing its stream at once matches the re-check.
        await request(hub).get(`${V1}/devices`).set('X-Xenon-API-Key', removedKey).expect(401);
        // Only that organisation: what they hold elsewhere, and other people's streams, stay.
        await settle();
        expect(elsewhereLive.isOpen(), 'their stream in another organisation stays').to.equal(true);
        expect(other.isOpen(), "a bystander's stream stays").to.equal(true);
      } finally {
        for (const l of [live, keyLive, elsewhereLive, other]) l.destroy();
      }
    });

    it('a role Entra changed at sign-in closes their event streams there, to reopen with it', async () => {
      const o = await org();
      await configure(o.id);
      const oid = randomUUID();
      const email = `moved.${randomUUID().slice(0, 6)}@contoso.com`;
      const cookie = await entraSignIn(o.slug, oid, ['Xenon.Admin'], email);
      expect(cookie).to.not.equal(null);
      const bystander = await signedIn(o.id, 'engineer');
      const baseUrl = `http://127.0.0.1:${(hub.address() as import('net').AddressInfo).port}`;
      const live = await openEvents(baseUrl, { Cookie: cookie! }, hub);
      const other = await openEvents(baseUrl, { Cookie: bystander.cookie }, hub);
      try {
        const started = Date.now();
        // Still allowed to watch as a viewer, but no longer as an admin.
        expect(await entraSignIn(o.slug, oid, ['Xenon.Viewer'], email)).to.not.equal(null);
        expect(await within(live.closed, 2_000), 'their stream closed').to.equal(true);
        expect(Date.now() - started).to.be.below(2_000);
        expect(await live.closed).to.equal('no longer allowed to watch');
        await settle();
        expect(other.isOpen(), "a bystander's stream stays").to.equal(true);
      } finally {
        live.destroy();
        other.destroy();
      }
    });
  });
});
