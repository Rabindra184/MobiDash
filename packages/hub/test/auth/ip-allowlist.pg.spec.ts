/**
 * Per-organisation IP allowlists (ADR-0053) on the real Hub against a real Postgres. The Hub
 * trusts one proxy hop, so each request names its client address in `X-Forwarded-For`.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import type { UserService } from '../../src/auth/UserService';
import { runAdmin } from '../../src/cli/admin';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';
const PASSWORD = 'ip allowlist test password';
const BOOTSTRAP = 'ip-bootstrap-key';
const OFFICE = '203.0.113.7';
const AWAY = '198.51.100.9';

(TEST_DATABASE_URL ? describe : describe.skip)('IP allowlists (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let users: UserService;
  let keys: ApiKeyService;
  let n = 0;

  before(async () => {
    testDb = createTestDb('ip_allowlist');
    db = testDb.db;
    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: null,
      apiKey: BOOTSTRAP,
      allowedOrigins: [],
      devMode: false,
      trustProxy: true,
      loginLimiter: new LoginRateLimiter({ emailLimit: 1000 }),
      ipPolicyTtlMs: 0,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    users = (server as any).userService;
    keys = new ApiKeyService(db);
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await testDb.drop();
  });

  async function org(): Promise<string> {
    const id = `o_${++n}_${randomUUID().slice(0, 6)}`;
    await db.organization.create({
      data: { id, name: `O ${id}`, slug: `s-${id}`.replace(/_/g, '-') },
    });
    return id;
  }
  async function person(orgId: string, role: 'org_admin' | 'engineer' = 'engineer') {
    const email = `p${++n}-${randomUUID().slice(0, 6)}@example.com`;
    const user = await users.createUser({ email, name: `P${n}`, password: PASSWORD });
    await users.addMembership(user.id, orgId, role);
    return { id: user.id as string, email };
  }
  async function keyOf(orgId: string, role: 'org_admin' | 'engineer' = 'org_admin') {
    const p = await person(orgId, role);
    return (
      await keys.create({ orgId, owner: { type: 'user', id: p.id }, name: 'k', scopes: 'all' })
    ).key;
  }
  const from = (address: string, headers: Record<string, string> = {}) => ({
    'X-Forwarded-For': address,
    ...headers,
  });
  const put = (key: string, address: string, body: object) =>
    request(server)
      .put(`${V1}/security/settings`)
      .set(from(address, { 'X-Xenon-API-Key': key }))
      .send(body);
  /** An organisation whose list holds only the office. */
  async function lockedOrg() {
    const o = await org();
    const admin = await keyOf(o);
    await put(admin, OFFICE, {
      ipAllowlistEnabled: true,
      ipAllowlist: [{ cidr: '203.0.113.0/24', label: 'Office' }],
    }).expect(200);
    return { o, admin };
  }

  it('saves a list, shows the caller their address, and refuses lists that would lock them out', async () => {
    const o = await org();
    const admin = await keyOf(o);
    const view = await request(server)
      .get(`${V1}/security/settings`)
      .set(from(AWAY, { 'X-Xenon-API-Key': admin }))
      .expect(200);
    expect(view.body).to.include({ ipAllowlistEnabled: false, yourAddress: AWAY });
    // On without the caller's own address: refused.
    const out = await put(admin, AWAY, {
      ipAllowlistEnabled: true,
      ipAllowlist: ['203.0.113.0/24'],
    }).expect(409);
    expect(out.body.error).to.equal('would_lock_out');
    // On and empty: refused.
    expect(
      (await put(admin, AWAY, { ipAllowlistEnabled: true, ipAllowlist: [] }).expect(400)).body
        .error,
    ).to.equal('empty_allowlist');
    // Bad entries: refused.
    await put(admin, AWAY, { ipAllowlist: ['10.0.0.1/8'] }).expect(400);
    // Saved while off; nothing changes yet.
    await put(admin, AWAY, {
      ipAllowlist: [{ cidr: '203.0.113.0/24', label: 'Office' }, '2001:db8::/32'],
    }).expect(200);
    const saved = await put(admin, OFFICE, { ipAllowlistEnabled: true }).expect(200);
    expect(saved.body.ipAllowlist).to.deep.equal([
      { cidr: '203.0.113.0/24', label: 'Office' },
      { cidr: '2001:db8::/32' },
    ]);
    const ev = await db.auditEvent.findFirst({
      where: { action: 'security.update', organizationId: o },
      orderBy: { id: 'desc' },
    });
    expect(ev.detail).to.deep.include({ ipAllowlistEnabled: true, ipAllowlistEntries: 2 });
  });

  it("refuses the organisation's keys from outside the list with 403, never 401, and audits it", async () => {
    const { o, admin } = await lockedOrg();
    const res = await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': admin }))
      .expect(403);
    expect(res.body.error).to.equal('ip_not_allowed');
    await request(server)
      .get(`${V1}/me`)
      .set(from(OFFICE, { 'X-Xenon-API-Key': admin }))
      .expect(200);
    // A forged left-most entry does not help: the proxy's own (right-most) entry counts.
    await request(server)
      .get(`${V1}/me`)
      .set(from(`${OFFICE}, ${AWAY}`, { 'X-Xenon-API-Key': admin }))
      .expect(403);
    // Recorded without being awaited by the request: wait for it.
    let ev: any = null;
    for (let i = 0; i < 100 && !ev; i++) {
      ev = await db.auditEvent.findFirst({
        where: { action: 'auth.ip_denied', organizationId: o },
      });
      if (!ev) await new Promise((r) => setTimeout(r, 20));
    }
    expect(ev?.ip).to.equal(AWAY);
    // A wrong key is still a plain 401.
    await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': 'xk_nope' }))
      .expect(401);
  });

  it('leaves other organisations and the bootstrap key alone', async () => {
    await lockedOrg();
    const other = await keyOf(await org());
    await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': other }))
      .expect(200);
    await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': BOOTSTRAP }))
      .expect(200);
  });

  it('covers /wd/hub and /xenon/mcp', async () => {
    const { admin } = await lockedOrg();
    const wd = await request(server)
      .post('/wd/hub/session')
      .set(from(AWAY, { 'X-Xenon-API-Key': admin }))
      .send({ capabilities: {} });
    expect(wd.status).to.equal(403);
    const mcp = await request(server)
      .post('/xenon/mcp')
      .set(
        from(AWAY, {
          'X-Xenon-API-Key': admin,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        }),
      )
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(mcp.status).to.equal(403);
    expect(mcp.body.error).to.equal('ip_not_allowed');
    let ev: any = null;
    for (let i = 0; i < 100 && !ev; i++) {
      ev = await db.auditEvent.findFirst({
        where: { action: 'auth.ip_denied', targetId: '/xenon/mcp' },
      });
      if (!ev) await new Promise((r) => setTimeout(r, 20));
    }
    expect(ev, 'the MCP refusal is audited').to.not.equal(null);
  });

  it('holds WebSocket upgrades to the list too, by the address the proxy appended', async () => {
    const { admin } = await lockedOrg();
    const port = (server.address() as AddressInfo).port;
    /** The HTTP status the screen socket's upgrade is refused with (null: it opened). */
    const upgrade = (address: string) =>
      new Promise<number | null>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${V1}/devices/no-such-udid/screen`, {
          headers: { 'X-Xenon-API-Key': admin, 'X-Forwarded-For': address },
        });
        ws.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.terminate();
        });
        ws.on('open', () => {
          resolve(null);
          ws.close();
        });
        ws.on('error', () => resolve(-1));
      });
    // Outside: refused before anything else is looked at.
    expect(await upgrade(AWAY)).to.equal(401);
    // A forged left-most entry does not help.
    expect(await upgrade(`${OFFICE}, ${AWAY}`)).to.equal(401);
    // Inside: past authentication, to the device lookup (there is no such device).
    expect(await upgrade(OFFICE)).to.equal(404);
  });

  it('signs a person in only from an allowed address, and a cookie from outside is 403', async () => {
    const { o } = await lockedOrg();
    const p = await person(o);
    const away = await request(server)
      .post(`${V1}/auth/login`)
      .set(from(AWAY))
      .send({ email: p.email, password: PASSWORD })
      .expect(403);
    expect(away.body.error).to.equal('ip_not_allowed');
    expect(away.headers['set-cookie']).to.equal(undefined);
    // A wrong password from outside is still the plain 401.
    await request(server)
      .post(`${V1}/auth/login`)
      .set(from(AWAY))
      .send({ email: p.email, password: 'wrong password here' })
      .expect(401);
    const ok = await request(server)
      .post(`${V1}/auth/login`)
      .set(from(OFFICE))
      .send({ email: p.email, password: PASSWORD })
      .expect(200);
    const cookie = (ok.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
    await request(server)
      .get(`${V1}/me`)
      .set(from(OFFICE, { Cookie: cookie }))
      .expect(200);
    const moved = await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { Cookie: cookie }))
      .expect(403);
    expect(moved.body.error).to.equal('ip_not_allowed');
    // The exception is for a browser's own sign-out only: never without the CSRF header, never
    // for a key.
    await request(server)
      .post(`${V1}/auth/logout`)
      .set(from(AWAY, { Cookie: cookie }))
      .expect(403);
    const key = (
      await keys.create({ orgId: o, owner: { type: 'user', id: p.id }, name: 'k', scopes: 'all' })
    ).key;
    const keyOut = await request(server)
      .post(`${V1}/auth/logout`)
      .set(from(AWAY, { 'X-Xenon-API-Key': key }))
      .expect(403);
    expect(keyOut.body.error).to.equal('ip_not_allowed');
    // Signing out still works from there (and only that): the cookie is cleared, the session ends.
    const out = await request(server)
      .post(`${V1}/auth/logout`)
      .set(from(AWAY, { Cookie: cookie, 'X-Xenon-CSRF': ok.body.csrfToken }))
      .expect(204);
    expect(String(out.headers['set-cookie'] ?? '')).to.match(/xenon_session=;/);
    await request(server)
      .get(`${V1}/me`)
      .set(from(OFFICE, { Cookie: cookie }))
      .expect(401);
  });

  it('lands a sign-in in an organisation that allows it, and never switches into one that does not', async () => {
    const { o: locked } = await lockedOrg();
    const open = await org();
    const p = await person(locked);
    await users.addMembership(p.id, open, 'viewer');
    const res = await request(server)
      .post(`${V1}/auth/login`)
      .set(from(AWAY))
      .send({ email: p.email, password: PASSWORD })
      .expect(200);
    expect(res.body.organizations.map((x: any) => x.id)).to.deep.equal([open]);
    const h = from(AWAY, {
      Cookie: (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0],
      'X-Xenon-CSRF': res.body.csrfToken,
    });
    const sw = await request(server)
      .post(`${V1}/session/organization`)
      .set(h)
      .send({ orgId: locked })
      .expect(403);
    expect(sw.body.error).to.equal('ip_not_allowed');
    // Still usable where it is.
    expect(
      (await request(server).get(`${V1}/me`).set(h).expect(200)).body.organization.id,
    ).to.equal(open);
    // An organisation the caller is not in answers as before: not found.
    const stranger = await lockedOrg();
    await request(server)
      .post(`${V1}/session/organization`)
      .set(h)
      .send({ orgId: stranger.o })
      .expect(404);
  });

  it('the CLI turns a list off, keeping its entries', async () => {
    const { o, admin } = await lockedOrg();
    await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': admin }))
      .expect(403);
    expect(await runAdmin(['ip-allowlist-off', '--org', o], db)).to.match(
      /Turned the IP allowlist/,
    );
    await request(server)
      .get(`${V1}/me`)
      .set(from(AWAY, { 'X-Xenon-API-Key': admin }))
      .expect(200);
    const row = await db.orgSecuritySettings.findUnique({ where: { organizationId: o } });
    expect(row.ipAllowlist).to.have.length(1);
    expect(await runAdmin(['ip-allowlist-off', '--org', o], db)).to.match(/already off/);
  });
});
