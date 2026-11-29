/**
 * Agent sign-in on the real Hub (docs/adr/0045): register, authorize, consent in the dashboard's
 * browser session, the token exchange, and `/xenon/mcp` as the grant, against real Postgres and a
 * fake Node. Then what ends a grant and what it holds: refresh reuse, revocation, a role change, a
 * user leaving, a replayed or expired code. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { createHash, randomBytes } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { SlidingWindowLimiter } from '../../src/auth/SlidingWindowLimiter';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER_ORG = 'org_oauth_other';
const PASSWORD = 'oauth flow test password';
const REDIRECT = 'http://127.0.0.1:7777/callback';
const OAUTH = '/xenon/api/v1/oauth';
const RPC = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
/** What `devices:read` alone shows on a Hub with self-healing (its two read tools). */
const READ_ONLY_TOOLS = [
  'xenon_healing_events',
  'xenon_lab_info',
  'xenon_list_devices',
  'xenon_selector_health',
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Browser {
  userId: string;
  headers: Record<string, string>;
}

interface SignedIn {
  clientId: string;
  access: string;
  refresh: string;
  scope: string;
  grantId: string;
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Agent sign-in with OAuth on /xenon/mcp (real Hub, real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let users: any;
    let node: FakeNode;
    let base: string;
    let n = 0;

    const generous = () => new SlidingWindowLimiter({ limit: 10_000, windowMs: 60_000 });

    async function person(role: 'org_admin' | 'engineer' | 'viewer', orgId = ORG) {
      n++;
      const u = await users.createUser({
        email: `agent-owner-${n}@example.com`,
        name: `Owner ${n}`,
        password: PASSWORD,
      });
      await users.addMembership(u.id, orgId, role);
      return u;
    }

    async function browserOf(user: { id: string; email: string }): Promise<Browser> {
      const res = await request(base)
        .post('/xenon/api/v1/auth/login')
        .send({ email: user.email, password: PASSWORD })
        .expect(200);
      const cookie = String(res.headers['set-cookie'][0]).split(';')[0];
      return { userId: user.id, headers: { Cookie: cookie, 'X-Xenon-CSRF': res.body.csrfToken } };
    }

    async function register(): Promise<string> {
      const res = await request(base)
        .post(`${OAUTH}/register`)
        .send({ client_name: 'Flow test agent', redirect_uris: [REDIRECT] })
        .expect(201);
      expect(res.body).to.not.have.property('client_secret');
      return res.body.client_id;
    }

    /** Authorize as the agent would: answers the consent request's id and the PKCE verifier. */
    async function authorize(clientId: string, scope?: string) {
      const verifier = randomBytes(48).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const res = await request(base)
        .get(`${OAUTH}/authorize`)
        .query({
          client_id: clientId,
          redirect_uri: REDIRECT,
          response_type: 'code',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'agent-state',
          resource: `${base}/xenon/mcp`,
          ...(scope !== undefined && { scope }),
        })
        .expect(302);
      const m = /^\/xenon\/#\/oauth\/consent\/([0-9a-f-]+)$/.exec(res.headers.location);
      expect(m, res.headers.location).to.not.equal(null);
      return { id: m![1], verifier };
    }

    /** Consent in the browser: answers the code the redirect carries. */
    async function consent(browser: Browser, id: string): Promise<string> {
      await request(base).get(`${OAUTH}/consent/${id}`).set(browser.headers).expect(200);
      const res = await request(base)
        .post(`${OAUTH}/consent/${id}`)
        .set(browser.headers)
        .send({ allow: true })
        .expect(200);
      const back = new URL(res.body.redirectTo);
      expect(`${back.origin}${back.pathname}`).to.equal(REDIRECT);
      expect(back.searchParams.get('state')).to.equal('agent-state');
      return back.searchParams.get('code')!;
    }

    const exchange = (clientId: string, code: string, verifier: string) =>
      request(base)
        .post(`${OAUTH}/token`)
        .type('form')
        .send({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: REDIRECT,
          resource: `${base}/xenon/mcp`,
        });

    const refreshWith = (clientId: string, refresh: string) =>
      request(base)
        .post(`${OAUTH}/token`)
        .type('form')
        .send({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refresh });

    async function signIn(browser: Browser, scope?: string): Promise<SignedIn> {
      const clientId = await register();
      const { id, verifier } = await authorize(clientId, scope);
      const code = await consent(browser, id);
      const res = await exchange(clientId, code, verifier).expect(200);
      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.body.token_type).to.equal('Bearer');
      expect(res.body.access_token).to.match(/^xoa_/);
      expect(res.body.refresh_token).to.match(/^xor_/);
      const grant = await db.oAuthGrant.findFirst({
        where: { clientId, rotatedFrom: null },
        orderBy: { createdAt: 'desc' },
      });
      return {
        clientId,
        access: res.body.access_token,
        refresh: res.body.refresh_token,
        scope: res.body.scope,
        grantId: grant.id,
      };
    }

    let rpcId = 0;
    const mcp = (access: string, method: string, params: object = {}) =>
      request(base)
        .post('/xenon/mcp')
        .set(RPC)
        .set('Authorization', `Bearer ${access}`)
        .send({ jsonrpc: '2.0', id: ++rpcId, method, params });
    const toolsOf = async (access: string) =>
      ((await mcp(access, 'tools/list').expect(200)).body.result.tools as { name: string }[])
        .map((t) => t.name)
        .sort();
    const callTool = async (access: string, name: string, args: object = {}) => {
      const res = await mcp(access, 'tools/call', { name, arguments: args }).expect(200);
      // A tool the caller may not see is a protocol error or a tool error, depending on the SDK.
      if (res.body.error) return { isError: true, body: res.body.error };
      const text = res.body.result.content[0].text;
      let body: any = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* the SDK's own refusal is plain text */
      }
      return { isError: res.body.result.isError === true, body };
    };

    const auditActions = async (action: string) =>
      db.auditEvent.findMany({ where: { action }, orderBy: { id: 'asc' } });

    before(async () => {
      testDb = createTestDb('oauth_flow_test');
      db = testDb.db;
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll',
        apiKey: 'bootstrap-oauth-flow',
        allowedOrigins: [],
        devMode: false,
        oauthLimiters: {
          register: generous(),
          authorize: generous(),
          token: generous(),
          revoke: generous(),
        },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      users = (server as any).userService;
      node = new FakeNode(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`);
      await node.connect({ name: 'oauth-mac', enrollmentToken: 'enroll' });
      node.inventory([{ udid: 'pixel', platform: 'android' }]);
      for (let i = 0; i < 100 && (await db.device.count()) === 0; i++) await sleep(25);
      await db.organization.create({
        data: { id: OTHER_ORG, name: 'Other', slug: 'oauth-other' },
      });
    });

    after(async () => {
      await node?.crash();
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      // Every test starts from a free phone.
      await db.sdkLease.updateMany({
        where: { state: { not: 'ENDED' } },
        data: { state: 'ENDED', endReason: 'test_reset' },
      });
      await db.deviceLease.updateMany({
        where: { state: 'ACTIVE' },
        data: { state: 'RELEASED', releasedAt: new Date() },
      });
      await db.device.updateMany({ data: { lifecycleState: 'AVAILABLE' } });
    });

    it('publishes the discovery documents on the root, naming this Hub', async () => {
      const pr = await request(base)
        .get('/.well-known/oauth-protected-resource/xenon/mcp')
        .expect(200);
      expect(pr.body.resource).to.equal(`${base}/xenon/mcp`);
      expect(pr.body.authorization_servers).to.deep.equal([base]);
      const as = await request(base).get('/.well-known/oauth-authorization-server').expect(200);
      expect(as.body.token_endpoint).to.equal(`${base}${OAUTH}/token`);
      expect(as.body.code_challenge_methods_supported).to.deep.equal(['S256']);
      const challenge = await request(base).post('/xenon/mcp').set(RPC).send({}).expect(401);
      expect(challenge.headers['www-authenticate']).to.equal(
        `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/xenon/mcp"`,
      );
    });

    it('signs an agent in end to end, and /xenon/mcp answers as the grant within its scopes', async () => {
      const owner = await person('engineer');
      const browser = await browserOf(owner);
      const agent = await signIn(browser, 'devices:read');
      expect(agent.scope).to.equal('devices:read');
      expect(await toolsOf(agent.access)).to.deep.equal(READ_ONLY_TOOLS);
      const listed = await callTool(agent.access, 'xenon_list_devices');
      expect(listed.isError).to.equal(false);
      expect(listed.body.map((d: any) => d.udid)).to.deep.equal(['pixel']);
      const info = await callTool(agent.access, 'xenon_lab_info');
      expect(info.body).to.include({ organizationId: ORG, userId: owner.id, actorType: 'user' });
      expect(info.body.scopes).to.deep.equal(['devices:read']);

      // The grant is the person's own, listed for them without any token.
      const grants = await request(base).get(`${OAUTH}/grants`).set(browser.headers).expect(200);
      expect(grants.body.items.map((g: any) => g.id)).to.deep.equal([agent.grantId]);
      expect(JSON.stringify(grants.body)).to.not.contain('xoa_').and.not.contain('xor_');

      const consents = await auditActions('oauth.consent');
      expect(consents.at(-1).actorId).to.equal(owner.id);
      expect(consents.at(-1).detail).to.include({ decision: 'allow', scopes: 'devices:read' });
      const registered = await auditActions('oauth.client_register');
      expect(registered.length).to.be.greaterThan(0);
      for (const e of [...consents, ...registered]) {
        const said = JSON.stringify({ reason: e.reason, detail: e.detail, target: e.targetId });
        expect(said).to.not.match(/code=|state=|agent-state|xoa_|xor_/);
      }
    });

    it('never takes the access token on /xenon/api or /wd/hub', async () => {
      const agent = await signIn(await browserOf(await person('engineer')));
      await request(base)
        .get('/xenon/api/v1/devices')
        .set('Authorization', `Bearer ${agent.access}`)
        .expect(401);
      await request(base)
        .get('/wd/hub/status')
        .set('Authorization', `Bearer ${agent.access}`)
        .expect(401);
    });

    it('rotates the refresh token, and a rotated one presented again revokes the grant', async () => {
      const agent = await signIn(await browserOf(await person('engineer')));
      const first = await refreshWith(agent.clientId, agent.refresh).expect(200);
      expect(first.body.refresh_token).to.not.equal(agent.refresh);
      expect(await toolsOf(first.body.access_token)).to.include('xenon_acquire_device');
      const second = await refreshWith(agent.clientId, first.body.refresh_token).expect(200);

      // The first refresh token again: the whole sign-in ends, every token of it.
      const reused = await refreshWith(agent.clientId, agent.refresh).expect(400);
      expect(reused.body.error).to.equal('invalid_grant');
      for (const access of [agent.access, first.body.access_token, second.body.access_token]) {
        await mcp(access, 'tools/list').expect(401);
      }
      await refreshWith(agent.clientId, second.body.refresh_token).expect(400);
      const grant = await db.oAuthGrant.findUnique({ where: { id: agent.grantId } });
      expect(grant.revokedAt).to.not.equal(null);
      expect(grant.revokeReason).to.equal('refresh_reuse');
      const reuse = await auditActions('oauth.refresh_reuse');
      expect(reuse.at(-1).targetId).to.equal(agent.grantId);
    });

    it('refuses a refresh that adds scopes, and another client using the token', async () => {
      const agent = await signIn(await browserOf(await person('engineer')), 'devices:read');
      const wider = await request(base)
        .post(`${OAUTH}/token`)
        .type('form')
        .send({
          grant_type: 'refresh_token',
          client_id: agent.clientId,
          refresh_token: agent.refresh,
          scope: 'devices:read sessions:create',
        })
        .expect(400);
      expect(wider.body.error).to.equal('invalid_scope');
      const otherClient = await register();
      await refreshWith(otherClient, agent.refresh).expect(400);
      // Neither used the token up.
      await refreshWith(agent.clientId, agent.refresh).expect(200);
    });

    it('revoking a grant stops its tokens and ends the leases its agent took', async () => {
      const browser = await browserOf(await person('engineer'));
      const agent = await signIn(browser);
      const acquired = await callTool(agent.access, 'xenon_acquire_device', { udid: 'pixel' });
      expect(acquired.isError, JSON.stringify(acquired.body)).to.equal(false);
      const lease = await db.sdkLease.findUnique({ where: { id: acquired.body.lockId } });
      expect(lease.grantId).to.equal(agent.grantId);
      expect(lease.state).to.equal('GRANTED');

      await request(base)
        .delete(`${OAUTH}/grants/${agent.grantId}`)
        .set(browser.headers)
        .expect(204);
      await mcp(agent.access, 'tools/list').expect(401);
      await refreshWith(agent.clientId, agent.refresh).expect(400);
      const ended = await db.sdkLease.findUnique({ where: { id: acquired.body.lockId } });
      expect(ended.state).to.equal('ENDED');
      expect(ended.endReason).to.equal('grant_revoked');
      const revoked = await auditActions('oauth.grant_revoke');
      expect(revoked.at(-1).targetId).to.equal(agent.grantId);
      // Revoked once: a second revoke is the 404 of a grant that is not there.
      await request(base)
        .delete(`${OAUTH}/grants/${agent.grantId}`)
        .set(browser.headers)
        .expect(404);
    });

    it("lets an org admin revoke a member's grant, and nobody else", async () => {
      const agent = await signIn(await browserOf(await person('engineer')));
      const colleague = await browserOf(await person('engineer'));
      await request(base)
        .delete(`${OAUTH}/grants/${agent.grantId}`)
        .set(colleague.headers)
        .expect(404);
      const outsider = await browserOf(await person('org_admin', OTHER_ORG));
      await request(base)
        .delete(`${OAUTH}/grants/${agent.grantId}`)
        .set(outsider.headers)
        .expect(404);
      await mcp(agent.access, 'tools/list').expect(200);
      const admin = await browserOf(await person('org_admin'));
      await request(base).delete(`${OAUTH}/grants/${agent.grantId}`).set(admin.headers).expect(204);
      await mcp(agent.access, 'tools/list').expect(401);
    });

    it('revokes through RFC 7009 with the client id and any of its tokens', async () => {
      const agent = await signIn(await browserOf(await person('engineer')));
      const other = await register();
      // Another client's revoke does nothing, with the same answer.
      await request(base)
        .post(`${OAUTH}/revoke`)
        .type('form')
        .send({ client_id: other, token: agent.access })
        .expect(200);
      await mcp(agent.access, 'tools/list').expect(200);
      await request(base)
        .post(`${OAUTH}/revoke`)
        .type('form')
        .send({ client_id: agent.clientId, token: agent.access })
        .expect(200);
      await mcp(agent.access, 'tools/list').expect(401);
      await refreshWith(agent.clientId, agent.refresh).expect(400);
    });

    it('feels a role change on the next call: a demoted engineer keeps what a viewer has', async () => {
      const owner = await person('engineer');
      const agent = await signIn(await browserOf(owner));
      expect(await toolsOf(agent.access)).to.include('xenon_acquire_device');
      await users.changeRole(ORG, owner.id, 'viewer');
      expect(await toolsOf(agent.access)).to.deep.equal(READ_ONLY_TOOLS);
      const refused = await callTool(agent.access, 'xenon_acquire_device', { udid: 'pixel' });
      expect(refused.isError).to.equal(true);
    });

    it('cuts off a user who leaves: grants revoked, agent leases ended', async () => {
      const owner = await person('engineer');
      const agent = await signIn(await browserOf(owner));
      const acquired = await callTool(agent.access, 'xenon_acquire_device', { udid: 'pixel' });
      expect(acquired.isError, JSON.stringify(acquired.body)).to.equal(false);
      await users.removeMembership(ORG, owner.id);
      await mcp(agent.access, 'tools/list').expect(401);
      const grant = await db.oAuthGrant.findUnique({ where: { id: agent.grantId } });
      expect(grant.revokeReason).to.equal('user_departed');
      const lease = await db.sdkLease.findUnique({ where: { id: acquired.body.lockId } });
      expect(lease.state).to.equal('ENDED');
      expect(lease.endReason).to.equal('grant_revoked');
    });

    it('cuts off a disabled user too', async () => {
      const owner = await person('engineer');
      const agent = await signIn(await browserOf(owner));
      await users.setStatus(owner.id, 'disabled');
      await mcp(agent.access, 'tools/list').expect(401);
      const grant = await db.oAuthGrant.findUnique({ where: { id: agent.grantId } });
      expect(grant.revokeReason).to.equal('user_departed');
    });

    it('kills the WebDriver token minted under a grant when the grant is revoked', async () => {
      const browser = await browserOf(await person('engineer'));
      const agent = await signIn(browser);
      const caps = await callTool(agent.access, 'xenon_session_capabilities', {
        capabilities: { platformName: 'Android' },
      });
      expect(caps.isError, JSON.stringify(caps.body)).to.equal(false);
      const url = new URL(caps.body.remoteServerUrl);
      expect(url.password).to.match(/^xwd1\./);
      const basic = `Basic ${Buffer.from(`xenon-session:${decodeURIComponent(url.password)}`).toString('base64')}`;
      await request(base).get('/wd/hub/status').set('Authorization', basic).expect(200);
      // It lasts a day, not the access token's hour: it stands on the grant, re-read every use.
      expect(caps.body.expiresAt - Date.now()).to.be.greaterThan(23 * 60 * 60_000);
      await request(base)
        .delete(`${OAUTH}/grants/${agent.grantId}`)
        .set(browser.headers)
        .expect(204);
      await request(base).get('/wd/hub/status').set('Authorization', basic).expect(401);
    });

    it('takes a code once: a replay is refused and revokes the grant the first exchange made', async () => {
      const browser = await browserOf(await person('engineer'));
      const clientId = await register();
      const { id, verifier } = await authorize(clientId);
      const code = await consent(browser, id);
      const first = await exchange(clientId, code, verifier).expect(200);
      const again = await exchange(clientId, code, verifier).expect(400);
      expect(again.body.error).to.equal('invalid_grant');
      await mcp(first.body.access_token, 'tools/list').expect(401);
    });

    it('refuses an expired code, a wrong verifier, and uses the code up either way', async () => {
      const browser = await browserOf(await person('engineer'));
      const clientId = await register();

      const late = await authorize(clientId);
      const lateCode = await consent(browser, late.id);
      await db.oAuthAuthorization.update({
        where: { id: late.id },
        data: { codeExpiresAt: new Date(Date.now() - 1000) },
      });
      const expired = await exchange(clientId, lateCode, late.verifier).expect(400);
      expect(expired.body.error).to.equal('invalid_grant');

      const wrong = await authorize(clientId);
      const wrongCode = await consent(browser, wrong.id);
      await exchange(clientId, wrongCode, randomBytes(48).toString('base64url')).expect(400);
      await exchange(clientId, wrongCode, wrong.verifier).expect(400);
    });

    it('answers consent only for the browser that opened it, and never for a key', async () => {
      const browser = await browserOf(await person('engineer'));
      const clientId = await register();
      const { id } = await authorize(clientId);
      await request(base).get(`${OAUTH}/consent/${id}`).set(browser.headers).expect(200);
      const colleague = await browserOf(await person('engineer'));
      const theirs = await request(base)
        .get(`${OAUTH}/consent/${id}`)
        .set(colleague.headers)
        .expect(404);
      const nothing = await request(base)
        .get(`${OAUTH}/consent/never-${id}`)
        .set(colleague.headers)
        .expect(404);
      expect(theirs.body).to.deep.equal(nothing.body);
      await request(base)
        .post(`${OAUTH}/consent/${id}`)
        .set(colleague.headers)
        .send({ allow: true })
        .expect(404);
      const key = await request(base)
        .get(`${OAUTH}/consent/${id}`)
        .set('X-Xenon-API-Key', 'bootstrap-oauth-flow')
        .expect(403);
      expect(key.body.error).to.equal('dashboard_sign_in_required');
      // Without the CSRF header the browser's POST is refused before it is read.
      await request(base)
        .post(`${OAUTH}/consent/${id}`)
        .set({ Cookie: browser.headers.Cookie })
        .send({ allow: true })
        .expect(403);
      // Denied: the agent learns access_denied, and the request is spent.
      const denied = await request(base)
        .post(`${OAUTH}/consent/${id}`)
        .set(browser.headers)
        .send({ allow: false })
        .expect(200);
      expect(new URL(denied.body.redirectTo).searchParams.get('error')).to.equal('access_denied');
      await request(base)
        .post(`${OAUTH}/consent/${id}`)
        .set(browser.headers)
        .send({ allow: true })
        .expect(404);
    });

    it('lets a refresh narrow the new access token, and the grant keeps its scopes', async () => {
      const agent = await signIn(await browserOf(await person('engineer')));
      const narrow = await request(base)
        .post(`${OAUTH}/token`)
        .type('form')
        .send({
          grant_type: 'refresh_token',
          client_id: agent.clientId,
          refresh_token: agent.refresh,
          scope: 'devices:read',
        })
        .expect(200);
      expect(narrow.body.scope).to.equal('devices:read');
      expect(await toolsOf(narrow.body.access_token)).to.deep.equal(READ_ONLY_TOOLS);
      const refused = await callTool(narrow.body.access_token, 'xenon_acquire_device', {
        udid: 'pixel',
      });
      expect(refused.isError).to.equal(true);
      const full = await refreshWith(agent.clientId, narrow.body.refresh_token).expect(200);
      expect(full.body.scope).to.equal('devices:read reservations:own sessions:create');
      expect(await toolsOf(full.body.access_token)).to.include('xenon_acquire_device');
    });

    it('ends a sign-in unused past the idle window, or past its end', async () => {
      const idle = await signIn(await browserOf(await person('engineer')));
      await db.oAuthGrant.update({
        where: { id: idle.grantId },
        data: { lastUsedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) },
      });
      await mcp(idle.access, 'tools/list').expect(401);
      await refreshWith(idle.clientId, idle.refresh).expect(400);

      const ended = await signIn(await browserOf(await person('engineer')));
      await db.oAuthGrant.update({
        where: { id: ended.grantId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await mcp(ended.access, 'tools/list').expect(401);
      await refreshWith(ended.clientId, ended.refresh).expect(400);

      const fresh = await signIn(await browserOf(await person('engineer')));
      const grant = await db.oAuthGrant.findUnique({ where: { id: fresh.grantId } });
      const days = (grant.expiresAt.getTime() - grant.createdAt.getTime()) / (24 * 60 * 60_000);
      expect(Math.round(days)).to.equal(90);
    });

    it("caps an SSO member's sign-in at the organisation's apiKeyMaxDays", async () => {
      const owner = await person('engineer');
      const browser = await browserOf(owner);
      await db.membership.update({
        where: { userId_organizationId: { userId: owner.id, organizationId: ORG } },
        data: { source: 'sso' },
      });
      await db.ssoConfig.upsert({
        where: { organizationId: ORG },
        create: {
          organizationId: ORG,
          tenantId: '00000000-0000-0000-0000-000000000185',
          clientId: 'sso-client',
          clientSecretEnc: 'v1.x.y.z',
          roleMap: {},
          apiKeyMaxDays: 7,
        },
        update: { apiKeyMaxDays: 7 },
      });
      try {
        const agent = await signIn(browser);
        const grant = await db.oAuthGrant.findUnique({ where: { id: agent.grantId } });
        const days = (grant.expiresAt.getTime() - grant.createdAt.getTime()) / (24 * 60 * 60_000);
        expect(Math.round(days)).to.equal(7);
      } finally {
        await db.ssoConfig.deleteMany({ where: { organizationId: ORG } });
      }
    });

    it('refuses authorize requests directly, never by redirecting to the agent', async () => {
      const clientId = await register();
      const base_ = {
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: 'code',
        code_challenge: 'x'.repeat(43),
        code_challenge_method: 'S256',
      };
      for (const bad of [
        { code_challenge_method: 'plain' },
        { code_challenge: 'short' },
        { response_type: 'token' },
        { resource: 'https://elsewhere.example/xenon/mcp' },
        { scope: 'members:manage' },
        { redirect_uri: 'http://127.0.0.1:7777/other' },
      ]) {
        const res = await request(base)
          .get(`${OAUTH}/authorize`)
          .query({ ...base_, ...bad });
        expect(res.status, JSON.stringify(bad)).to.equal(400);
        expect(res.headers.location, JSON.stringify(bad)).to.equal(undefined);
      }
      await request(base)
        .post(`${OAUTH}/register`)
        .send({ redirect_uris: ['http://agent.example.com/cb'] })
        .expect(400);
    });
  },
);
