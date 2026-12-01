/**
 * Sign-in with a generic OpenID Connect provider (ADR-0054) on the real Hub against a real
 * Postgres and a fake provider: saving the settings (discovery through the guard), the sign-in
 * itself keyed on (issuer, sub), roles from the configured claim, deny by default.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { createHubServer } from '../../src/server';
import { FakeOidc, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET } from '../support/FakeOidc';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';
const SECRET_KEY = 'o'.repeat(40);

(TEST_DATABASE_URL ? describe : describe.skip)(
  'generic OpenID Connect sign-in (real Postgres)',
  function () {
    this.timeout(120_000);
    let testDb: TestDb;
    let db: any;
    let idp: FakeOidc;
    let savedKey: string | undefined;
    const servers: http.Server[] = [];
    let n = 0;

    async function boot(allowPrivate: boolean): Promise<http.Server> {
      const s = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: null,
        apiKey: 'oidc-bootstrap',
        allowedOrigins: [],
        devMode: false,
        publicUrl: 'http://localhost:4723',
        loginLimiter: new LoginRateLimiter({ emailLimit: 1000 }),
        ssoAllowPrivate: allowPrivate,
        // Tests write allowlists straight to the database, past the cache a save would clear.
        ipPolicyTtlMs: 0,
      });
      await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
      servers.push(s);
      return s;
    }

    before(async () => {
      savedKey = process.env.XENON_SECRETS_KEY;
      process.env.XENON_SECRETS_KEY = SECRET_KEY;
      testDb = createTestDb('generic_oidc');
      db = testDb.db;
      idp = new FakeOidc();
      await idp.start();
    });
    after(async () => {
      for (const s of servers) await new Promise((r) => s.close(r));
      await idp.stop();
      if (savedKey === undefined) delete process.env.XENON_SECRETS_KEY;
      else process.env.XENON_SECRETS_KEY = savedKey;
      await testDb.drop();
    });

    async function org() {
      // One issuer belongs to one organisation: earlier tests' settings make way.
      await db.ssoConfig.deleteMany({ where: { tenantId: idp.issuer } });
      const id = `o_${++n}_${randomUUID().slice(0, 6)}`;
      const slug = `s-${id}`.replace(/_/g, '-');
      await db.organization.create({ data: { id, name: `Org ${id}`, slug } });
      const key = (
        await new ApiKeyService(db).create({
          orgId: id,
          owner: { type: 'service_account', id: (await sa(id)).id },
          name: 'k',
          scopes: 'all',
        })
      ).key;
      return { id, slug, key };
    }
    const sa = (orgId: string) =>
      db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role: 'org_admin', createdBy: 'test' },
      });
    const settings = (over: Record<string, unknown> = {}) => ({
      provider: 'oidc',
      issuer: idp.issuer,
      clientId: OIDC_CLIENT_ID,
      clientSecret: OIDC_CLIENT_SECRET,
      rolesClaim: 'groups',
      displayName: 'Acme SSO',
      roleMap: { 'xenon-admins': 'org_admin', 'xenon-users': 'engineer' },
      localPasswords: true,
      sessionMaxMinutes: 60,
      apiKeyMaxDays: 30,
      ...over,
    });
    const cookiesOf = (res: request.Response): string[] =>
      ((res.headers['set-cookie'] as unknown as string[] | undefined) ?? []).map(String);

    /** Saves settings, marks them tested (the test flow is Entra's, unchanged) and enables. */
    async function enabledOrg(server: http.Server) {
      const o = await org();
      await request(server)
        .put(`${V1}/auth/sso/config`)
        .set('X-Xenon-API-Key', o.key)
        .send(settings())
        .expect(200);
      await db.ssoConfig.update({
        where: { organizationId: o.id },
        data: { testedAt: new Date() },
      });
      await request(server)
        .post(`${V1}/auth/sso/config/enable`)
        .set('X-Xenon-API-Key', o.key)
        .expect(200);
      return o;
    }

    /** One sign-in round trip; the provider answers `claims` (with the Hub's nonce). */
    async function signIn(server: http.Server, slug: string, claims: Record<string, unknown>) {
      const start = await request(server)
        .get(`${V1}/auth/sso/start`)
        .query({ org: slug })
        .expect(302);
      expect(
        start.headers.location.startsWith(`${idp.issuer}/protocol/openid-connect/auth?`),
      ).to.equal(true);
      const bind = cookiesOf(start)
        .find((c) => c.startsWith('xenon_sso_bind='))!
        .split(';')[0];
      const { code, state, nonce } = idp.authorize(start.headers.location);
      idp.nextIdToken = await idp.issue({ nonce, ...claims });
      return request(server)
        .get(`${V1}/auth/sso/callback`)
        .query({ state, code })
        .set('Cookie', bind)
        .expect(302);
    }

    it('saves a provider only through the guard: a private issuer needs the opt-in', async () => {
      const closed = await boot(false);
      const o = await org();
      const res = await request(closed)
        .put(`${V1}/auth/sso/config`)
        .set('X-Xenon-API-Key', o.key)
        .send(settings())
        .expect(400);
      expect(res.body.error).to.equal('bad_issuer');
    });

    it('saves the discovered endpoints and shows the provider, never the secret', async () => {
      const server = await boot(true);
      const o = await org();
      const saved = await request(server)
        .put(`${V1}/auth/sso/config`)
        .set('X-Xenon-API-Key', o.key)
        .send(settings())
        .expect(200);
      expect(saved.body).to.include({
        provider: 'oidc',
        issuer: idp.issuer,
        tenantId: null,
        rolesClaim: 'groups',
        displayName: 'Acme SSO',
        enabled: false,
      });
      expect(JSON.stringify(saved.body)).to.not.include(OIDC_CLIENT_SECRET);
      const row = await db.ssoConfig.findUnique({ where: { organizationId: o.id } });
      expect(row.tokenEndpoint).to.equal(`${idp.issuer}/protocol/openid-connect/token`);
      // A discovery document naming another issuer is refused.
      idp.discoveryOverride = { issuer: 'https://evil.example' };
      try {
        const bad = await request(server)
          .put(`${V1}/auth/sso/config`)
          .set('X-Xenon-API-Key', o.key)
          .send(settings({ clientSecret: undefined }))
          .expect(400);
        expect(bad.body.error).to.equal('bad_issuer');
      } finally {
        idp.discoveryOverride = {};
      }
      // Changing the roles claim clears the test.
      await db.ssoConfig.update({
        where: { organizationId: o.id },
        data: { testedAt: new Date() },
      });
      await request(server)
        .put(`${V1}/auth/sso/config`)
        .set('X-Xenon-API-Key', o.key)
        .send(settings({ clientSecret: undefined, rolesClaim: 'roles' }))
        .expect(200);
      expect(
        (await db.ssoConfig.findUnique({ where: { organizationId: o.id } })).testedAt,
      ).to.equal(null);
    });

    it('signs a person in by (issuer, sub) with the role their claim maps to', async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      const opts = await request(server).get(`${V1}/auth/sso/options`).query({ org: o.slug });
      expect(opts.body).to.deep.equal({ enabled: true, provider: 'oidc', label: 'Acme SSO' });
      const cb = await signIn(server, o.slug, {
        sub: 'okta-user-1',
        email: 'person@acme.example',
        groups: ['everyone', 'xenon-users'],
      });
      expect(cb.headers.location).to.equal('/xenon/');
      const session = cookiesOf(cb)
        .find((c) => c.startsWith('xenon_session='))!
        .split(';')[0];
      const me = await request(server).get(`${V1}/me`).set('Cookie', session).expect(200);
      expect(me.body).to.include({ role: 'engineer' });
      const identity = await db.userIdentity.findFirst({ where: { oid: 'okta-user-1' } });
      expect(identity).to.include({ tenantId: idp.issuer, organizationId: o.id });
      const s = await db.userSession.findFirst({ where: { userId: identity.userId } });
      expect(s.method).to.equal('sso');
      // client_secret_basic, which every provider must accept (RFC 6749 2.3.1).
      expect(idp.lastClientAuth).to.equal('basic');
    });

    it('denies by default: a claim value the map does not name grants nothing', async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      const cb = await signIn(server, o.slug, {
        sub: 'okta-user-2',
        email: 'other@acme.example',
        groups: ['everyone'],
      });
      expect(cb.headers.location).to.equal('/xenon/#/sso-denied?reason=no_role');
      expect(cookiesOf(cb).some((c) => c.startsWith('xenon_session=') && !/=;/.test(c))).to.equal(
        false,
      );
      expect(await db.userIdentity.count({ where: { oid: 'okta-user-2' } })).to.equal(0);
    });

    it("follows the provider's key rotation: an unknown key id refetches the keys once", async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      const first = await signIn(server, o.slug, {
        sub: 'rot-1',
        email: 'rot@acme.example',
        groups: ['xenon-users'],
      });
      expect(first.headers.location).to.equal('/xenon/');
      await idp.rotateKey();
      const second = await signIn(server, o.slug, {
        sub: 'rot-1',
        email: 'rot@acme.example',
        groups: ['xenon-users'],
      });
      expect(second.headers.location).to.equal('/xenon/');
    });

    it('falls back to client_secret_post for a registration that refuses Basic', async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      idp.onlyClientAuth = 'post';
      try {
        const cb = await signIn(server, o.slug, {
          sub: 'post-1',
          email: 'post@acme.example',
          groups: ['xenon-users'],
        });
        expect(cb.headers.location).to.equal('/xenon/');
        expect(idp.lastClientAuth).to.equal('post');
      } finally {
        idp.onlyClientAuth = null;
      }
    });

    it('denies when the provider refuses the code exchange (a rotated client secret)', async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      idp.rotatedSecret = 'a-secret-the-hub-does-not-have';
      try {
        const cb = await signIn(server, o.slug, { sub: 'u9', groups: ['xenon-admins'] });
        expect(cb.headers.location).to.equal('/xenon/#/sso-denied?reason=bad_token');
      } finally {
        idp.rotatedSecret = null;
      }
    });

    it("makes no session from an address the organisation's IP allowlist refuses (ADR-0053)", async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      await db.orgSecuritySettings.create({
        data: {
          organizationId: o.id,
          ipAllowlistEnabled: true,
          ipAllowlist: [{ cidr: '203.0.113.0/24' }],
        },
      });
      // Supertest arrives from 127.0.0.1 and this Hub trusts no proxy: outside the list.
      const cb = await signIn(server, o.slug, {
        sub: 'ip-1',
        email: 'ip@acme.example',
        groups: ['xenon-users'],
      });
      expect(cb.headers.location).to.equal('/xenon/#/sso-denied?reason=ip_not_allowed');
      expect(cookiesOf(cb).some((c) => c.startsWith('xenon_session=') && !/=;/.test(c))).to.equal(
        false,
      );
    });

    it('turns away a token for another audience', async () => {
      const server = await boot(true);
      const o = await enabledOrg(server);
      const start = await request(server).get(`${V1}/auth/sso/start`).query({ org: o.slug });
      const bind = cookiesOf(start)
        .find((c) => c.startsWith('xenon_sso_bind='))!
        .split(';')[0];
      const { code, state, nonce } = idp.authorize(start.headers.location);
      idp.nextIdToken = await idp.issue(
        { nonce, sub: 'u3', groups: ['xenon-admins'] },
        { audience: 'another-app' },
      );
      const cb = await request(server)
        .get(`${V1}/auth/sso/callback`)
        .query({ state, code })
        .set('Cookie', bind)
        .expect(302);
      expect(cb.headers.location).to.equal('/xenon/#/sso-denied?reason=bad_token');
    });
  },
);
