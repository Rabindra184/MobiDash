/**
 * The audit log (ADR-0014) on the real Hub: every audited action, driven through the Hub's own
 * routes, writes one record with the right organisation, actor and outcome; failures are recorded;
 * reading and export are organisation-scoped and need `audit:read`; the table is append-only; no
 * secret ever lands in it.
 *
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { UserService } from '../../src/auth/UserService';
import { AuditService } from '../../src/audit/AuditService';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_A = 'org_audit_a';
const ORG_B = 'org_audit_b';
const PASSWORD = 'audit trail password';
const V1 = '/xenon/api/v1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Headers = Record<string, string>;

(TEST_DATABASE_URL ? describe : describe.skip)('Audit log (real Hub, real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let users: UserService;
  let keys: ApiKeyService;
  let server: http.Server;
  let port: number;
  let node: FakeNode;
  const bootstrap = `bootstrap-${randomUUID()}`;
  /** Org A's admin key, its id and service account; B's admin key; viewer and engineer keys. */
  let adminA: { headers: Headers; keyId: string; key: string; actorId: string };
  let asB: Headers;
  let viewerA: Headers;
  let engineerA: { headers: Headers; keyId: string; actorId: string };
  let n = 0;
  /** Every secret the tests used, to search the stored records for. */
  const secrets: string[] = [PASSWORD, bootstrap];

  const call = (method: string, path: string, headers: Headers, body?: object) => {
    const r = (request(server) as any)[method](path).set(headers);
    return body === undefined ? r : r.send(body);
  };

  async function serviceAccountKey(orgId: string, role: string) {
    const sa = await db.serviceAccount.create({
      data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
    });
    const { key, record } = await keys.create({
      orgId,
      owner: { type: 'service_account', id: sa.id },
      name: `key-${n}`,
      scopes: 'all',
    });
    secrets.push(key);
    return { headers: { 'X-Xenon-API-Key': key }, keyId: record.id, key, actorId: sa.id };
  }

  async function member(orgId: string, role: 'org_admin' | 'engineer' | 'viewer') {
    const u = await users.createUser({
      email: `audit${++n}@example.com`,
      password: PASSWORD,
    });
    await users.addMembership(u.id, orgId, role);
    return u;
  }

  async function signIn(email: string, password = PASSWORD) {
    const res = await call('post', `${V1}/auth/login`, {}, { email, password });
    if (res.status !== 200) return { res, headers: {} as Headers };
    const cookie = String(res.headers['set-cookie'][0]).split(';')[0];
    secrets.push(cookie.split('=')[1], res.body.csrfToken);
    return { res, headers: { Cookie: cookie, 'X-Xenon-CSRF': res.body.csrfToken } as Headers };
  }

  /** Records of `action` in `orgId` since `since` (a record id), oldest first. */
  async function recorded(orgId: string, action: string, since: bigint) {
    return db.auditEvent.findMany({
      where: { organizationId: orgId, action, id: { gt: since } },
      orderBy: { id: 'asc' },
    });
  }

  /** Waits for exactly `count` records of `action` (some are written without being awaited). */
  async function expectRecords(orgId: string, action: string, since: bigint, count = 1) {
    let rows: any[] = [];
    for (let i = 0; i < 100; i++) {
      rows = await recorded(orgId, action, since);
      if (rows.length >= count) break;
      await sleep(20);
    }
    await sleep(50);
    rows = await recorded(orgId, action, since);
    expect(
      rows.map((r: any) => `${r.action}:${r.outcome}`),
      action,
    ).to.have.length(count);
    return rows;
  }

  async function mark(): Promise<bigint> {
    const last = await db.auditEvent.findFirst({ orderBy: { id: 'desc' } });
    return last ? BigInt(last.id) : 0n;
  }

  before(async () => {
    testDb = createTestDb('audit_log_test');
    db = testDb.db;
    users = new UserService(db);
    keys = new ApiKeyService(db);
    await db.organization.create({ data: { id: ORG_A, name: 'Audit A', slug: 'audit-a' } });
    await db.organization.create({ data: { id: ORG_B, name: 'Audit B', slug: 'audit-b' } });
    adminA = await serviceAccountKey(ORG_A, 'org_admin');
    asB = (await serviceAccountKey(ORG_B, 'org_admin')).headers;
    viewerA = (await serviceAccountKey(ORG_A, 'viewer')).headers;
    engineerA = await serviceAccountKey(ORG_A, 'engineer');

    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: 'enroll-me',
      apiKey: bootstrap,
      allowedOrigins: [],
      isMultiNode: true,
      devMode: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-audit', enrollmentToken: 'enroll-me' });
    await db.node.update({ where: { id: node.nodeId }, data: { organizationId: ORG_A } });
    node.inventory([{ udid: 'pixel-a' }]);
    for (let i = 0; i < 200; i++) {
      if ((await db.device.count({ where: { organizationId: ORG_A } })) === 1) break;
      await sleep(25);
    }
  });

  after(async () => {
    await node?.crash();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (testDb) await testDb.drop();
  });

  describe('sign-in', () => {
    it('records a success with the user, the organisation and the address', async () => {
      const u = await member(ORG_A, 'engineer');
      const since = await mark();
      const { res } = await signIn(u.email);
      expect(res.status).to.equal(200);
      const [row] = await expectRecords(ORG_A, 'auth.sign_in', since);
      expect(row).to.include({ actorType: 'user', actorId: u.id, outcome: 'success' });
      expect(row.targetId).to.equal(u.id);
      expect(row.ip).to.match(/127\.0\.0\.1/);
    });

    it("records a wrong password in each of the account's organisations, as anonymous", async () => {
      const u = await member(ORG_A, 'engineer');
      await users.addMembership(u.id, ORG_B, 'viewer');
      const since = await mark();
      expect((await signIn(u.email, 'not the password at all')).res.status).to.equal(401);
      for (const org of [ORG_A, ORG_B]) {
        const [row] = await expectRecords(org, 'auth.sign_in', since);
        expect(row).to.include({ actorType: 'anonymous', outcome: 'failure', targetId: u.id });
        expect(row.reason).to.equal('wrong password');
      }
    });

    it('records nothing for an email no account has', async () => {
      const since = await mark();
      expect((await signIn('nobody-at-all@example.com')).res.status).to.equal(401);
      await sleep(100);
      expect(await db.auditEvent.count({ where: { id: { gt: since } } })).to.equal(0);
    });

    it('records sign-out and a password change by the user', async () => {
      const u = await member(ORG_A, 'engineer');
      const { headers } = await signIn(u.email);
      const since = await mark();
      await call('post', `${V1}/auth/password`, headers, {
        current: PASSWORD,
        next: 'a brand new long password',
      }).expect(204);
      const [changed] = await expectRecords(ORG_A, 'auth.password_change', since);
      expect(changed).to.include({ actorType: 'user', actorId: u.id });
      await call('post', `${V1}/auth/logout`, headers).expect(204);
      const [out] = await expectRecords(ORG_A, 'auth.sign_out', since);
      expect(out).to.include({ actorType: 'user', actorId: u.id, targetId: u.id });
    });
  });

  it('records an admin handing out a reset link, and the reset by the user it was for', async () => {
    const u = await member(ORG_A, 'engineer');
    const since = await mark();
    const link = await call('post', `${V1}/members/${u.id}/reset-link`, adminA.headers).expect(200);
    const token = String(link.body.url).split('/').pop()!;
    secrets.push(token);
    const [minted] = await expectRecords(ORG_A, 'auth.reset_link', since);
    expect(minted).to.include({ actorId: adminA.actorId, targetId: u.id });
    await call(
      'post',
      `${V1}/auth/reset-password`,
      {},
      { token, password: 'a reset long password' },
    ).expect(200);
    const [reset] = await expectRecords(ORG_A, 'auth.password_reset', since);
    // Redeemed through the link by its own user.
    expect(reset).to.include({ actorType: 'user', actorId: u.id, targetId: u.id });
  });

  it('records an automatic quarantine as the Hub, with no address', async () => {
    const device = await db.device.findFirst({ where: { udid: 'pixel-a' } });
    const { DeviceAdminService } = await import('../../src/device/DeviceAdminService');
    const admin = new DeviceAdminService(db, {
      quarantineAfterFailures: 1,
      audit: new AuditService(db),
    });
    const since = await mark();
    expect(await admin.recordGrantFailure(device.id, 'adb offline')).to.equal(true);
    const [row] = await expectRecords(ORG_A, 'device.quarantine', since);
    expect(row).to.include({ actorType: 'system', actorId: 'hub', ip: null, targetId: 'pixel-a' });
    expect(row.detail).to.include({ automatic: true });
    await call('post', `${V1}/devices/${device.id}/unquarantine`, adminA.headers, {}).expect(200);
  });

  describe('keys, service accounts and members', () => {
    it('records key creation and revocation by the acting key, without the key', async () => {
      const since = await mark();
      const created = await call('post', `${V1}/api-keys`, adminA.headers, {
        name: 'ci',
        scopes: ['devices:read'],
      }).expect(201);
      secrets.push(created.body.key);
      const [row] = await expectRecords(ORG_A, 'api_key.create', since);
      expect(row).to.include({
        actorType: 'service_account',
        actorId: adminA.actorId,
        keyId: adminA.keyId,
        targetType: 'api_key',
        targetId: created.body.record?.id ?? created.body.id,
      });
      await call('delete', `${V1}/api-keys/${row.targetId}`, adminA.headers).expect(204);
      const [revoked] = await expectRecords(ORG_A, 'api_key.revoke', since);
      expect(revoked).to.include({ outcome: 'success', targetId: row.targetId });
      // Revoking again is refused, and recorded as such.
      await call('delete', `${V1}/api-keys/${row.targetId}`, adminA.headers).expect(404);
      const rows = await expectRecords(ORG_A, 'api_key.revoke', since, 2);
      expect(rows[1].outcome).to.equal('failure');
    });

    it('records service-account creation and disabling', async () => {
      const since = await mark();
      const res = await call('post', `${V1}/service-accounts`, adminA.headers, {
        name: 'robot',
        role: 'viewer',
      }).expect(201);
      const id = res.body.serviceAccount.id;
      const [made] = await expectRecords(ORG_A, 'service_account.create', since);
      expect(made).to.include({ targetId: id, actorId: adminA.actorId });
      await call('patch', `${V1}/service-accounts/${id}`, adminA.headers, {
        disabled: true,
      }).expect(200);
      const [changed] = await expectRecords(ORG_A, 'service_account.update', since);
      expect(changed.detail).to.include({ disabled: true });
    });

    it('records invite, join, role change and removal; a refused one as a failure', async () => {
      const since = await mark();
      const email = `invitee${++n}@example.com`;
      const invited = await call('post', `${V1}/members/invite`, adminA.headers, {
        email,
        role: 'viewer',
      }).expect(200);
      const token = String(invited.body.url).split('/').pop()!;
      secrets.push(token);
      const [inv] = await expectRecords(ORG_A, 'member.invite', since);
      expect(inv).to.include({ actorId: adminA.actorId, targetType: 'user' });

      await call(
        'post',
        `${V1}/auth/accept-invite`,
        {},
        {
          token,
          password: PASSWORD,
        },
      ).expect(200);
      const [joined] = await expectRecords(ORG_A, 'member.join', since);
      // Redeemed by the invitee, who is the actor.
      expect(joined).to.include({ actorType: 'user', actorId: inv.targetId });

      await call('patch', `${V1}/members/${inv.targetId}`, adminA.headers, {
        role: 'engineer',
      }).expect(200);
      const [role] = await expectRecords(ORG_A, 'member.role_change', since);
      expect(role.detail).to.deep.equal({ role: 'engineer', from: 'viewer' });

      // Org A's only org-admin user cannot be demoted: refused, and recorded.
      await call('patch', `${V1}/members/${inv.targetId}`, adminA.headers, {
        role: 'org_admin',
      }).expect(200);
      const demote = await call('patch', `${V1}/members/${inv.targetId}`, adminA.headers, {
        role: 'viewer',
      });
      expect(demote.status).to.be.greaterThanOrEqual(400);
      const changes = await expectRecords(ORG_A, 'member.role_change', since, 3);
      expect(changes[2]).to.include({ outcome: 'failure' });
      expect(changes[2].reason).to.match(/admin/i);

      await call('delete', `${V1}/members/${inv.targetId}`, adminA.headers);
      const [removed] = await expectRecords(ORG_A, 'member.remove', since);
      expect(removed.outcome).to.equal('failure');
    });
  });

  describe('sessions, devices, reservations and control', () => {
    async function session(headers: Headers) {
      const res = await call('post', `${V1}/sessions`, headers, {
        capabilities: { platformName: 'Android', 'appium:udid': 'pixel-a', 'appium:app': 'x' },
        waitMs: 10_000,
      }).expect(201);
      return res.body;
    }

    it('records session create and end with the key that acted; never the capabilities', async () => {
      const since = await mark();
      const s = await session(engineerA.headers);
      const [created] = await expectRecords(ORG_A, 'session.create', since);
      expect(created).to.include({
        actorType: 'service_account',
        actorId: engineerA.actorId,
        targetId: s.sessionId,
      });
      expect(created.detail).to.deep.equal({ status: 'ALLOCATED', udid: 'pixel-a' });
      await call('delete', `${V1}/sessions/${s.sessionId}`, engineerA.headers).expect(204);
      const [ended] = await expectRecords(ORG_A, 'session.end', since);
      expect(ended).to.include({ actorId: engineerA.actorId, outcome: 'success' });
      expect(ended.detail).to.include({ state: 'ENDED', udid: 'pixel-a' });
    });

    it('records maintenance and quarantine, and a change refused while the device is leased', async () => {
      const since = await mark();
      const { id } = await db.device.findFirst({ where: { udid: 'pixel-a' } });
      const devicePath = `${V1}/devices/${id}`;
      const s = await session(adminA.headers);
      await call('post', `${devicePath}/block`, adminA.headers, {}).expect(409);
      const [refused] = await expectRecords(ORG_A, 'device.maintenance_enter', since);
      expect(refused).to.include({ outcome: 'failure', targetId: 'pixel-a' });
      expect(refused.reason).to.match(/leased/i);
      await call('delete', `${V1}/sessions/${s.sessionId}`, adminA.headers).expect(204);

      await call('post', `${devicePath}/block`, adminA.headers, {
        reason: 'cable',
      }).expect(200);
      await call('post', `${devicePath}/unblock`, adminA.headers, {}).expect(200);
      await call('post', `${devicePath}/quarantine`, adminA.headers, {
        reason: 'flaky',
      }).expect(200);
      await call('post', `${devicePath}/unquarantine`, adminA.headers, {}).expect(200);
      const rows = await expectRecords(ORG_A, 'device.maintenance_enter', since, 2);
      expect(rows[1]).to.include({ outcome: 'success', actorId: adminA.actorId });
      expect(rows[1].detail).to.include({ note: 'cable', state: 'MAINTENANCE' });
      await expectRecords(ORG_A, 'device.maintenance_exit', since);
      const [q] = await expectRecords(ORG_A, 'device.quarantine', since);
      expect(q.detail).to.include({ note: 'flaky' });
      await expectRecords(ORG_A, 'device.unquarantine', since);
    });

    it("records reservations, and a refused release of someone else's", async () => {
      const since = await mark();
      await call('post', '/xenon/api/reservation/pixel-a/reserve', adminA.headers, {
        duration: 300_000,
      }).expect(200);
      const [made] = await expectRecords(ORG_A, 'reservation.create', since);
      expect(made).to.include({ actorId: adminA.actorId, targetId: 'pixel-a' });
      await call('post', '/xenon/api/reservation/pixel-a/reserve', adminA.headers, {
        duration: 600_000,
      }).expect(200);
      await expectRecords(ORG_A, 'reservation.extend', since);
      await call('post', '/xenon/api/reservation/pixel-a/release', engineerA.headers, {}).expect(
        403,
      );
      const [refused] = await expectRecords(ORG_A, 'reservation.release', since);
      expect(refused).to.include({ outcome: 'failure', actorId: engineerA.actorId });
      await call('post', '/xenon/api/reservation/pixel-a/release', adminA.headers, {}).expect(200);
      const releases = await expectRecords(ORG_A, 'reservation.release', since, 2);
      expect(releases[1]).to.include({ outcome: 'success' });
      expect(releases[1].detail).to.include({ owner: adminA.actorId });
    });

    it('records taking and releasing remote control once, not per input', async () => {
      const s = await session(engineerA.headers);
      const since = await mark();
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}${V1}/devices/pixel-a/screen?session=${s.sessionId}`,
        { headers: engineerA.headers },
      );
      const messages: any[] = [];
      ws.on('message', (data, binary) => !binary && messages.push(JSON.parse(String(data))));
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      for (let i = 0; i < 100 && !messages.some((m) => m.type === 'meta'); i++) await sleep(20);
      for (let i = 0; i < 5; i++) ws.send(JSON.stringify({ t: 'touch', a: 0, x: i, y: i }));
      const [take] = await expectRecords(ORG_A, 'control.take', since);
      expect(take).to.include({
        outcome: 'success',
        actorId: engineerA.actorId,
        keyId: engineerA.keyId,
        targetId: 'pixel-a',
      });
      expect(take.ip).to.match(/127\.0\.0\.1/);
      ws.close();
      await expectRecords(ORG_A, 'control.release', since);
      await expectRecords(ORG_A, 'control.take', since, 1);
      await call('delete', `${V1}/sessions/${s.sessionId}`, engineerA.headers).expect(204);
    });
  });

  describe('legacy use and denials', () => {
    it('records use of a path outside the organisation-scoped routes once per actor and route', async () => {
      const since = await mark();
      // No legacy route is left: the guard still lets a platform admin through, to a 404.
      for (let i = 0; i < 3; i++) {
        await call('get', '/xenon/api/nodes', { 'X-Xenon-API-Key': bootstrap }).expect(404);
      }
      const [row] = await expectRecords(DEFAULT_ORG_ID, 'legacy.access', since);
      expect(row).to.include({ actorType: 'bootstrap', targetId: 'GET /xenon/api/nodes' });
    });

    it('records a missing permission, de-duplicated, with the route masked', async () => {
      const since = await mark();
      for (let i = 0; i < 3; i++) {
        await call('get', '/xenon/api/nodes?apiKey=hidden', viewerA).expect(403);
        await call('get', `${V1}/audit`, viewerA).expect(403);
      }
      const rows = await expectRecords(ORG_A, 'permission.denied', since, 2);
      expect(rows.map((r: any) => r.targetId).sort()).to.deep.equal([
        'GET /xenon/api/nodes',
        'GET /xenon/api/v1/audit',
      ]);
      expect(rows.map((r: any) => r.reason).sort()).to.deep.equal([
        'needs audit:read',
        'needs legacy:access',
      ]);
    });
  });

  describe('reading and export', () => {
    it('needs audit:read: viewers and engineers are refused', async () => {
      await call('get', `${V1}/audit`, viewerA).expect(403);
      await call('get', `${V1}/audit/export`, engineerA.headers).expect(403);
    });

    it('lists only the caller organisation, newest first, with cursor pages and filters', async () => {
      const page = await call('get', `${V1}/audit?limit=3`, adminA.headers).expect(200);
      expect(page.body.events).to.have.length(3);
      expect(page.body.events.every((e: any) => e.orgId === ORG_A)).to.equal(true);
      const ids = page.body.events.map((e: any) => BigInt(e.id));
      expect(ids[0] > ids[1] && ids[1] > ids[2]).to.equal(true);
      const next = await call(
        'get',
        `${V1}/audit?limit=3&cursor=${page.body.next}`,
        adminA.headers,
      ).expect(200);
      expect(BigInt(next.body.events[0].id) < ids[2]).to.equal(true);
      const failures = await call('get', `${V1}/audit?outcome=failure`, adminA.headers).expect(200);
      expect(failures.body.events.length).to.be.greaterThan(0);
      expect(failures.body.events.every((e: any) => e.outcome === 'failure')).to.equal(true);
      await call('get', `${V1}/audit?action=not.real`, adminA.headers).expect(400);
      await call('get', `${V1}/audit?from=yesterday`, adminA.headers).expect(400);
      // B sees none of A's records.
      const ofB = await call('get', `${V1}/audit?limit=500`, asB).expect(200);
      expect(ofB.body.events.some((e: any) => e.orgId !== ORG_B)).to.equal(false);
    });

    it('exports NDJSON of the caller organisation only, and records the export', async () => {
      const since = await mark();
      const res = await call('get', `${V1}/audit/export`, adminA.headers).expect(200);
      expect(res.headers['content-type']).to.match(/application\/x-ndjson/);
      const lines = String(res.text)
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      expect(lines.length).to.be.greaterThan(10);
      expect(new Set(lines.map((l) => l.orgId))).to.deep.equal(new Set([ORG_A]));
      expect(lines[0].action).to.equal('audit.export');
      await expectRecords(ORG_A, 'audit.export', since);
      const ofB = String((await call('get', `${V1}/audit/export`, asB).expect(200)).text)
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      expect(ofB.some((l) => l.orgId !== ORG_B)).to.equal(false);
      // A capped export says where to go on.
      const capped = String(
        (await call('get', `${V1}/audit/export?limit=2`, adminA.headers).expect(200)).text,
      )
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      expect(capped).to.have.length(3);
      expect(capped[2]).to.deep.equal({ next: capped[1].id });
    });

    it('has no route that changes or removes a record', async () => {
      const [any] = await db.auditEvent.findMany({ where: { organizationId: ORG_A }, take: 1 });
      for (const method of ['put', 'patch', 'delete', 'post']) {
        for (const path of [`${V1}/audit`, `${V1}/audit/${any.id}`]) {
          const res = await call(method, path, adminA.headers, {});
          expect(res.status, `${method} ${path}`).to.equal(404);
        }
      }
    });
  });

  describe('storage', () => {
    it('refuses UPDATE, DELETE and TRUNCATE in the database', async () => {
      const [row] = await db.auditEvent.findMany({ take: 1 });
      const refused = async (fn: () => Promise<unknown>) =>
        fn().then(
          () => 'allowed',
          (err: Error) => err.message,
        );
      expect(
        await refused(() =>
          db.auditEvent.update({ where: { id: row.id }, data: { outcome: 'failure' } }),
        ),
      ).to.match(/append-only/);
      expect(await refused(() => db.auditEvent.deleteMany({}))).to.match(/append-only/);
      expect(await refused(() => db.$executeRawUnsafe('TRUNCATE "audit_events"'))).to.match(
        /append-only/,
      );
    });

    it('the retention sweep removes only records older than the retention period', async () => {
      const total = await db.auditEvent.count();
      const kept = new AuditService(db, { retentionDays: 365 });
      expect(await kept.purgeExpired()).to.equal(0);
      expect(await db.auditEvent.count()).to.equal(total);
      await db.$executeRawUnsafe(
        `INSERT INTO "audit_events" (organization_id, occurred_at, actor_type, actor_id, action, outcome)
         VALUES ($1, now() - interval '500 days', 'system', 'test', 'auth.sign_in', 'success')`,
        ORG_B,
      );
      expect(await kept.purgeExpired()).to.equal(1);
      expect(await db.auditEvent.count()).to.equal(total);
      // Retention 0 keeps everything.
      expect(await new AuditService(db, { retentionDays: 0 }).purgeExpired()).to.equal(0);
    });

    it('never stores a key, password, cookie or one-time token', async () => {
      const rows = await db.auditEvent.findMany();
      const dump = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      expect(rows.length).to.be.greaterThan(20);
      for (const secret of secrets.filter((s) => s && s.length >= 8)) {
        expect(dump.includes(secret), 'a secret is in the audit log').to.equal(false);
      }
      expect(dump).to.not.include('apiKey=');
    });
  });
});
