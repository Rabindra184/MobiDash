/** API keys against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set. */
import { expect } from 'chai';
import type http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const KEY_FORMAT = /^xk_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/;

(TEST_DATABASE_URL ? describe : describe.skip)('ApiKeyService (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let svc: ApiKeyService;
  let n = 0;

  before(() => {
    testDb = createTestDb('api_keys_test');
    db = testDb.db;
    svc = new ApiKeyService(db);
  });
  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function org() {
    n++;
    return db.organization.create({ data: { id: `org_${n}`, name: `Org ${n}`, slug: `org-${n}` } });
  }
  async function serviceAccount(orgId: string, role = 'engineer') {
    return db.serviceAccount.create({
      data: { organizationId: orgId, name: 'ci', role, createdBy: 'test' },
    });
  }
  async function user(orgId: string | null, role = 'viewer', extra: any = {}) {
    n++;
    const u = await db.user.create({
      data: { email: `u${n}@example.com`, name: `U${n}`, ...extra },
    });
    if (orgId) await db.membership.create({ data: { userId: u.id, organizationId: orgId, role } });
    return u;
  }

  it('creates a key of the documented format and verifies it to the owner role and org', async () => {
    const o = await org();
    const sa = await serviceAccount(o.id, 'engineer');
    const { key, record } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'ci key',
      scopes: 'all',
    });
    expect(key).to.match(KEY_FORMAT);
    expect(key.slice(3, 11)).to.equal(record.prefix);
    const p = await svc.verify(key);
    expect(p).to.deep.include({
      orgId: o.id,
      role: 'engineer',
      platformAdmin: false,
      scopes: 'all',
      keyId: record.id,
      via: 'key',
    });
    expect(p!.actor).to.deep.equal({ type: 'service_account', id: sa.id });
  });

  it('stores only the hash and never returns it', async () => {
    const o = await org();
    const sa = await serviceAccount(o.id);
    const { key, record } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: ['devices:read'],
    });
    expect(record).to.not.have.property('hash');
    const row = await db.apiKey.findUnique({ where: { id: record.id } });
    expect(row.hash).to.match(/^[0-9a-f]{64}$/);
    expect(row.hash).to.not.include(key.slice(12));
    const listed = await svc.list(o.id);
    expect(listed).to.have.length(1);
    expect(JSON.stringify(listed)).to.not.include('hash');
    expect(listed[0]).to.not.have.property('hash');
    expect((await svc.verify(key))!.scopes).to.deep.equal(['devices:read']);
  });

  it('rejects a wrong secret, unknown prefix and malformed keys', async () => {
    const o = await org();
    const sa = await serviceAccount(o.id);
    const { key } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.verify(`${key.slice(0, 12)}${'A'.repeat(43)}`)).to.equal(null);
    expect(await svc.verify(`xk_${'B'.repeat(8)}_${'A'.repeat(43)}`)).to.equal(null);
    expect(await svc.verify('xk_short')).to.equal(null);
    expect(await svc.verify('not-a-key')).to.equal(null);
    expect(await svc.verify('')).to.equal(null);
  });

  it('revoke takes effect immediately and is scoped to the organisation', async () => {
    const o = await org();
    const other = await org();
    const sa = await serviceAccount(o.id);
    const { key, record } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.verify(key)).to.not.equal(null);
    expect(await svc.revoke(other.id, record.id)).to.equal(false);
    expect(await svc.verify(key)).to.not.equal(null);
    expect(await svc.revoke(o.id, record.id)).to.equal(true);
    expect(await svc.verify(key)).to.equal(null);
    expect(await svc.revoke(o.id, record.id)).to.equal(false);
  });

  it('rejects an expired key', async () => {
    const o = await org();
    const sa = await serviceAccount(o.id);
    const { key } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: 'all',
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await svc.verify(key)).to.equal(null);
    const live = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k2',
      scopes: 'all',
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await svc.verify(live.key)).to.not.equal(null);
  });

  it('rejects keys of a disabled service account or one in another organisation', async () => {
    const o = await org();
    const other = await org();
    const sa = await serviceAccount(o.id);
    const { key } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.verify(key)).to.not.equal(null);
    await db.serviceAccount.update({ where: { id: sa.id }, data: { disabledAt: new Date() } });
    expect(await svc.verify(key)).to.equal(null);

    const foreign = await serviceAccount(other.id);
    const mismatched = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: foreign.id },
      name: 'm',
      scopes: 'all',
    });
    expect(await svc.verify(mismatched.key)).to.equal(null);
    const missing = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: 'no-such-account' },
      name: 'm',
      scopes: 'all',
    });
    expect(await svc.verify(missing.key)).to.equal(null);
  });

  it('user keys take the membership role and the user platform flag', async () => {
    const o = await org();
    const other = await org();
    const u = await user(o.id, 'org_admin', { platformAdmin: true });
    const { key } = await svc.create({
      orgId: o.id,
      owner: { type: 'user', id: u.id },
      name: 'k',
      scopes: 'all',
    });
    const p = await svc.verify(key);
    expect(p).to.deep.include({ orgId: o.id, role: 'org_admin', platformAdmin: true });
    expect(p!.actor).to.deep.equal({ type: 'user', id: u.id });

    await db.membership.update({
      where: { userId_organizationId: { userId: u.id, organizationId: o.id } },
      data: { role: 'viewer' },
    });
    expect((await svc.verify(key))!.role).to.equal('viewer');

    // No membership in the key's organisation.
    const stranger = await user(other.id, 'org_admin');
    const strangerKey = await svc.create({
      orgId: o.id,
      owner: { type: 'user', id: stranger.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.verify(strangerKey.key)).to.equal(null);

    await db.user.update({ where: { id: u.id }, data: { status: 'disabled' } });
    expect(await svc.verify(key)).to.equal(null);
  });

  it('list filters by owner and stays within the organisation', async () => {
    const o = await org();
    const other = await org();
    const a = await serviceAccount(o.id);
    const b = await serviceAccount(o.id);
    for (const [owner, orgId] of [
      [a, o.id],
      [a, o.id],
      [b, o.id],
    ] as const) {
      await svc.create({
        orgId,
        owner: { type: 'service_account', id: owner.id },
        name: 'k',
        scopes: 'all',
      });
    }
    expect(await svc.list(o.id)).to.have.length(3);
    expect(await svc.list(o.id, { type: 'service_account', id: a.id })).to.have.length(2);
    expect(await svc.list(other.id)).to.have.length(0);
  });

  it('updates lastUsedAt at most once a minute per key', async () => {
    const o = await org();
    const sa = await serviceAccount(o.id);
    const { key, record } = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: sa.id },
      name: 'k',
      scopes: 'all',
    });
    const used = async () =>
      (await db.apiKey.findUnique({ where: { id: record.id } })).lastUsedAt as Date | null;
    expect(await used()).to.equal(null);
    await svc.verify(key);
    let first: Date | null = null;
    for (let i = 0; i < 50 && !first; i++) {
      await new Promise((r) => setTimeout(r, 20));
      first = await used();
    }
    expect(first).to.be.instanceOf(Date);
    await svc.verify(key);
    await new Promise((r) => setTimeout(r, 100));
    expect((await used())!.getTime()).to.equal(first!.getTime());
    // A fresh service (no in-memory throttle) also honours the stored timestamp.
    await new ApiKeyService(db).verify(key);
    await new Promise((r) => setTimeout(r, 100));
    expect((await used())!.getTime()).to.equal(first!.getTime());
  });

  it('hasUsableAdminKey needs a live key held by an org admin or platform admin', async () => {
    const o = await org();
    expect(await svc.hasUsableAdminKey()).to.equal(false);
    const eng = await serviceAccount(o.id, 'engineer');
    await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: eng.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.hasUsableAdminKey()).to.equal(false);
    const admin = await serviceAccount(o.id, 'org_admin');
    const made = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: admin.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.hasUsableAdminKey()).to.equal(true);
    await svc.revoke(o.id, made.record.id);
    expect(await svc.hasUsableAdminKey()).to.equal(false);
    const expired = await svc.create({
      orgId: o.id,
      owner: { type: 'service_account', id: admin.id },
      name: 'k',
      scopes: 'all',
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(expired.record.id).to.be.a('string');
    expect(await svc.hasUsableAdminKey()).to.equal(false);
    const pa = await user(o.id, 'viewer', { platformAdmin: true });
    await svc.create({
      orgId: o.id,
      owner: { type: 'user', id: pa.id },
      name: 'k',
      scopes: 'all',
    });
    expect(await svc.hasUsableAdminKey()).to.equal(true);
  });
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'API keys through the Hub (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let server: http.Server;
    let svc: ApiKeyService;

    before(async () => {
      testDb = createTestDb('api_keys_http_test');
      svc = new ApiKeyService(testDb.db);
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: 'boot-key',
        allowedOrigins: [],
        isMultiNode: true,
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      expect((server.address() as AddressInfo).port).to.be.greaterThan(0);
    });
    after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    it('authenticates a created key on a real request and refuses it at once when revoked', async () => {
      const org = await testDb.db.organization.upsert({
        where: { id: 'org_default' },
        update: {},
        create: { id: 'org_default', name: 'Default', slug: 'default' },
      });
      const sa = await testDb.db.serviceAccount.create({
        data: { organizationId: org.id, name: 'ci', role: 'viewer', createdBy: 'test' },
      });
      const { key, record } = await svc.create({
        orgId: org.id,
        owner: { type: 'service_account', id: sa.id },
        name: 'ci',
        scopes: 'all',
      });
      await request(server).get('/xenon/api/v1/devices').set('X-Xenon-API-Key', key).expect(200);
      await request(server)
        .get('/xenon/api/v1/devices')
        .set('Authorization', `Bearer ${key}`)
        .expect(200);
      await request(server)
        .get('/xenon/api/v1/devices')
        .set('X-Xenon-API-Key', `${key.slice(0, 12)}${'A'.repeat(43)}`)
        .expect(401);
      await request(server).get('/wd/hub/status').set('X-Xenon-API-Key', key).expect(200);

      expect(await svc.revoke(org.id, record.id)).to.equal(true);
      await request(server).get('/xenon/api/v1/devices').set('X-Xenon-API-Key', key).expect(401);
      await request(server).get('/wd/hub/status').set('X-Xenon-API-Key', key).expect(401);
    });
  },
);
