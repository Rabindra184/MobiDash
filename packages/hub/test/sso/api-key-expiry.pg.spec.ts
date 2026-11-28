/**
 * API keys of SSO users expire (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md,
 * "Stated limitation"): removing a leaver in Entra does not touch a key they made, so a key of a
 * user managed by an SSO organisation carries an expiry of at most `apiKeyMaxDays`. Real Postgres.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { ApiKeyExpiryError, ApiKeyService } from '../../src/auth/ApiKeyService';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const DAY = 24 * 60 * 60 * 1000;

(TEST_DATABASE_URL ? describe : describe.skip)(
  'API-key expiry for SSO users (real Postgres)',
  function () {
    this.timeout(60_000);
    let testDb: TestDb;
    let db: any;
    let keys: ApiKeyService;
    let n = 0;

    async function org(sso?: { enabled: boolean; apiKeyMaxDays: number }) {
      const id = `org_${++n}_${randomUUID().slice(0, 6)}`;
      await db.organization.create({ data: { id, name: id, slug: id.replace(/_/g, '-') } });
      if (sso) {
        await db.ssoConfig.create({
          data: {
            organizationId: id,
            tenantId: randomUUID(),
            clientId: 'client',
            clientSecretEnc: 'sealed',
            roleMap: {},
            enabled: sso.enabled,
            apiKeyMaxDays: sso.apiKeyMaxDays,
          },
        });
      }
      return id;
    }

    async function user(orgId: string, source: 'local' | 'sso') {
      const id = `u_${++n}_${randomUUID().slice(0, 6)}`;
      await db.user.create({ data: { id, email: `${id}@example.com`, name: id } });
      await db.membership.create({
        data: { userId: id, organizationId: orgId, role: 'engineer', source },
      });
      return id;
    }

    const make = (orgId: string, userId: string, expiresAt?: Date) =>
      keys.create({
        orgId,
        owner: { type: 'user', id: userId },
        name: 'k',
        scopes: 'all',
        ...(expiresAt ? { expiresAt } : {}),
      });

    before(() => {
      testDb = createTestDb('api_key_expiry');
      db = testDb.db;
      keys = new ApiKeyService(db);
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    it("an SSO user's new key expires in at most the configured days", async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const u = await user(o, 'sso');
      const before = Date.now();
      const { record } = await make(o, u);
      expect(record.expiresAt).to.be.instanceOf(Date);
      const at = record.expiresAt!.getTime();
      expect(at).to.be.within(before + 30 * DAY, Date.now() + 30 * DAY);
    });

    it('a longer requested expiry is refused', async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const u = await user(o, 'sso');
      let error: unknown;
      try {
        await make(o, u, new Date(Date.now() + 31 * DAY));
      } catch (err) {
        error = err;
      }
      expect(error).to.be.instanceOf(ApiKeyExpiryError);
      expect((error as Error).message).to.match(/30 days/);
      expect(await db.apiKey.count({ where: { organizationId: o } })).to.equal(0);
    });

    it('a key created with an explicit shorter expiry keeps it', async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const u = await user(o, 'sso');
      const asked = new Date(Date.now() + 5 * DAY);
      const { record } = await make(o, u, asked);
      expect(record.expiresAt!.getTime()).to.equal(asked.getTime());
    });

    it('an expired key is 401', async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const u = await user(o, 'sso');
      const { key, record } = await make(o, u);
      expect(await keys.verify(key)).to.not.equal(null);
      await db.apiKey.update({
        where: { id: record.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(await keys.verify(key)).to.equal(null);
    });

    it("local users' keys are unchanged", async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const u = await user(o, 'local');
      expect((await make(o, u)).record.expiresAt).to.equal(null);
      const far = new Date(Date.now() + 400 * DAY);
      expect((await make(o, u, far)).record.expiresAt!.getTime()).to.equal(far.getTime());
    });

    it("a service account's key is unchanged", async () => {
      const o = await org({ enabled: true, apiKeyMaxDays: 30 });
      const sa = await db.serviceAccount.create({
        data: { organizationId: o, name: 'ci', createdBy: 'test', role: 'engineer' },
      });
      const { record } = await keys.create({
        orgId: o,
        owner: { type: 'service_account', id: sa.id },
        name: 'k',
        scopes: 'all',
      });
      expect(record.expiresAt).to.equal(null);
    });

    it("an SSO user's key is capped while SSO is turned off (a secret rotation, say)", async () => {
      const o = await org({ enabled: false, apiKeyMaxDays: 30 });
      const u = await user(o, 'sso');
      const before = Date.now();
      const capped = (await make(o, u)).record.expiresAt!.getTime();
      expect(capped).to.be.within(before + 30 * DAY, Date.now() + 30 * DAY);
      let error: unknown;
      try {
        await make(o, u, new Date(Date.now() + 31 * DAY));
      } catch (err) {
        error = err;
      }
      expect(error).to.be.instanceOf(ApiKeyExpiryError);
      // A local member of the same organisation is not capped.
      const local = await user(o, 'local');
      expect((await make(o, local)).record.expiresAt).to.equal(null);
    });

    it('an SSO member of an organisation without SSO settings gets the 90-day default', async () => {
      const noConfig = await org();
      const u = await user(noConfig, 'sso');
      const before = Date.now();
      const at = (await make(noConfig, u)).record.expiresAt!.getTime();
      expect(at).to.be.within(before + 90 * DAY, Date.now() + 90 * DAY);
    });
  },
);
