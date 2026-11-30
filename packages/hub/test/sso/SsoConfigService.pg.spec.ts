/** Per-organisation Entra settings against a real Postgres and a fake Entra. */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import {
  SsoConfigError,
  SsoConfigService,
  ssoOnlyWithoutHttpsWarning,
} from '../../src/sso/SsoConfigService';
import { secretsFromEnv } from '../../src/ai/secrets';
import type { Principal } from '../../src/auth/principal';
import { FakeEntra } from '../support/FakeEntra';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const SECRET_KEY = 'x'.repeat(40);
// Ends in letters that are not hex, so its hint can never turn up inside a random id in the
// audit record (the old '9876' did, now and then).
const CLIENT_SECRET = 'super-secret-client-value-wxyz';

(TEST_DATABASE_URL ? describe : describe.skip)('SsoConfigService (real Postgres)', function () {
  this.timeout(60_000);
  let testDb: TestDb;
  let db: any;
  let entra: FakeEntra;
  let base: string;
  let audit: any[];
  let svc: SsoConfigService;
  let orgA: string;
  let orgB: string;
  const admin = (orgId: string): Principal => ({
    orgId,
    actor: { type: 'user', id: 'admin-1' },
    role: 'org_admin',
    platformAdmin: false,
    scopes: 'all',
    via: 'cookie',
  });
  const input = (over: Record<string, unknown> = {}) => ({
    tenantId: entra.tenantId,
    clientId: 'client-1',
    clientSecret: CLIENT_SECRET,
    roleMap: { 'group-1': 'engineer' as const },
    localPasswords: true,
    sessionMaxMinutes: 480,
    apiKeyMaxDays: 90,
    ...over,
  });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      expect(e).to.be.instanceOf(SsoConfigError);
      return (e as SsoConfigError).code;
    }
    return 'none';
  };
  const make = (publicUrl: string | null) =>
    new SsoConfigService(
      db,
      secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any),
      publicUrl,
      { record: async (e: any) => void audit.push(e) },
      undefined,
      base,
    );

  before(async () => {
    testDb = createTestDb('sso_cfg');
    db = testDb.db;
    entra = new FakeEntra();
    base = (await entra.start()).baseUrl;
  });
  after(async () => {
    await entra.stop();
    await testDb.drop();
  });
  beforeEach(async () => {
    audit = [];
    await db.ssoConfig.deleteMany({});
    await db.membership.deleteMany({});
    orgA = `a_${randomUUID()}`;
    orgB = `b_${randomUUID()}`;
    await db.organization.create({ data: { id: orgA, name: 'A', slug: `a-${randomUUID()}` } });
    await db.organization.create({ data: { id: orgB, name: 'B', slug: `b-${randomUUID()}` } });
    svc = make('https://hub.example.com');
  });

  it('refuses a tenant that is not a GUID', async () => {
    expect(await code(svc.save(orgA, admin(orgA), input({ tenantId: 'contoso.com' })))).to.equal(
      'bad_tenant',
    );
    expect(await code(svc.save(orgA, admin(orgA), input({ tenantId: '../x' })))).to.equal(
      'bad_tenant',
    );
  });

  it('refuses common and organizations', async () => {
    for (const t of ['common', 'organizations', 'consumers']) {
      expect(await code(svc.save(orgA, admin(orgA), input({ tenantId: t })))).to.equal(
        'bad_tenant',
      );
    }
  });

  it('refuses a tenant already used by another organisation', async () => {
    await svc.save(orgA, admin(orgA), input());
    expect(await code(svc.save(orgB, admin(orgB), input()))).to.equal('tenant_taken');
  });

  it('refuses to save when the public URL is not https but allows localhost', async () => {
    expect(await code(make('http://hub.example.com').save(orgA, admin(orgA), input()))).to.equal(
      'not_https',
    );
    expect(await code(make(null).save(orgA, admin(orgA), input()))).to.equal('not_https');
    const v = await make('http://localhost:4723').save(orgA, admin(orgA), input());
    expect(v.tenantId).to.equal(entra.tenantId);
  });

  it('judges the public URL by its real host, not a look-alike', async () => {
    for (const u of [
      'http://localhost.evil.com',
      'http://localhost@evil.com',
      'http://127.0.0.1.evil.com',
    ]) {
      expect(await code(make(u).save(orgA, admin(orgA), input())), u).to.equal('not_https');
    }
    for (const u of ['http://[::1]:4723', 'http://x.localhost']) {
      await make(u).save(orgA, admin(orgA), input());
    }
  });

  describe('tenant changes and isolation', () => {
    const TENANT_2 = '99999999-8888-7777-6666-555555555555';
    // Discovery for any tenant: the issuer a real directory would answer with.
    const anyTenant = (async (url: string) => {
      const t = String(url).split('/')[3];
      return new Response(
        JSON.stringify({ issuer: `https://login.microsoftonline.com/${t}/v2.0` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const makeAny = () =>
      new SsoConfigService(
        db,
        secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any),
        'https://hub.example.com',
        undefined,
        anyTenant,
      );

    it('a changed tenant clears the test and turns SSO off', async () => {
      const s = makeAny();
      await s.save(orgA, admin(orgA), input());
      await s.markTested(orgA);
      await s.enable(orgA, admin(orgA));
      await s.save(
        orgA,
        admin(orgA),
        input({ tenantId: TENANT_2, clientSecret: 'new-secret-value-2222' }),
      );
      const v = (await s.get(orgA))!;
      expect(v.tenantId).to.equal(TENANT_2);
      expect(v.testedAt).to.equal(null);
      expect(v.enabled).to.equal(false);
    });

    it('refuses a tenant change without a new secret', async () => {
      const s = makeAny();
      await s.save(orgA, admin(orgA), input());
      expect(
        await code(
          s.save(orgA, admin(orgA), input({ tenantId: TENANT_2, clientSecret: undefined })),
        ),
      ).to.equal('bad_input');
    });

    it('lets only one of two concurrent saves of the same tenant win', async () => {
      const s = makeAny();
      const r = await Promise.allSettled([
        s.save(orgA, admin(orgA), input()),
        s.save(orgB, admin(orgB), input()),
      ]);
      expect(r.filter((x) => x.status === 'fulfilled')).to.have.length(1);
      const lost = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
      expect((lost.reason as SsoConfigError).code).to.equal('tenant_taken');
    });

    it('answers not_configured for an organisation with no settings', async () => {
      await svc.save(orgA, admin(orgA), input());
      expect(await svc.get(orgB)).to.equal(null);
      expect(await code(svc.enable(orgB, admin(orgB)))).to.equal('not_configured');
    });

    it('refuses enable when the break-glass admin was removed after saving', async () => {
      const user = await db.user.create({
        data: { email: `bg-${randomUUID()}@x.io`, name: 'BG', passwordHash: 'scrypt$1$1$1$s$h' },
      });
      await db.membership.create({
        data: { userId: user.id, organizationId: orgA, role: 'org_admin', breakGlass: true },
      });
      await svc.save(orgA, admin(orgA), input({ localPasswords: false }));
      await svc.markTested(orgA);
      await db.membership.deleteMany({ where: { organizationId: orgA } });
      expect(await code(svc.enable(orgA, admin(orgA)))).to.equal('no_break_glass');
      // Disabling is never blocked.
      await svc.disable(orgA, admin(orgA));
    });
  });

  it('fails with discovery_failed when the directory cannot be reached', async () => {
    const bad = new SsoConfigService(
      db,
      secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any),
      'https://hub.example.com',
      undefined,
      undefined,
      'http://127.0.0.1:1',
    );
    expect(await code(bad.save(orgA, admin(orgA), input()))).to.equal('discovery_failed');
  });

  it('never returns the secret', async () => {
    const v = await svc.save(orgA, admin(orgA), input());
    const got = await svc.get(orgA);
    for (const view of [v, got]) {
      expect(JSON.stringify(view)).to.not.contain(CLIENT_SECRET);
      expect(view).to.not.have.property('clientSecret');
      expect(view).to.not.have.property('clientSecretEnc');
      expect(view!.clientSecretHint).to.equal('wxyz');
    }
  });

  it('stores the secret encrypted and bound to the organisation', async () => {
    await svc.save(orgA, admin(orgA), input());
    const row = await db.ssoConfig.findUnique({ where: { organizationId: orgA } });
    expect(row.clientSecretEnc).to.not.contain(CLIENT_SECRET);
    expect(await svc.secretFor(orgA)).to.equal(CLIENT_SECRET);
    // Copied under another organisation, it does not open.
    const secrets = secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any);
    expect(() => secrets.open(row.clientSecretEnc, orgB)).to.throw();
  });

  it('keeps the stored secret when none is sent, and a new secret clears the test', async () => {
    await svc.save(orgA, admin(orgA), input());
    await svc.markTested(orgA);
    await svc.save(orgA, admin(orgA), input({ clientSecret: undefined }));
    expect(await svc.secretFor(orgA)).to.equal(CLIENT_SECRET);
    expect((await svc.get(orgA))!.testedAt).to.not.equal(null);
    await svc.save(orgA, admin(orgA), input({ clientSecret: 'another-secret-value-1111' }));
    const v = (await svc.get(orgA))!;
    expect(v.testedAt).to.equal(null);
    expect(v.enabled).to.equal(false);
  });

  it('a session maximum above 7 days is refused (sessions never last longer)', async () => {
    expect(await code(svc.save(orgA, admin(orgA), input({ sessionMaxMinutes: 10_081 })))).to.equal(
      'bad_input',
    );
    expect(
      (await svc.save(orgA, admin(orgA), input({ sessionMaxMinutes: 10_080 }))).sessionMaxMinutes,
    ).to.equal(10_080);
  });

  it('the view carries the redirect URI built from the public URL', async () => {
    const v = await svc.save(orgA, admin(orgA), input());
    expect(v.redirectUri).to.equal('https://hub.example.com/xenon/api/v1/auth/sso/callback');
    expect(make('https://hub.example.com/').redirectUri()).to.equal(v.redirectUri);
    expect(make(null).redirectUri()).to.equal(null);
    expect(make('  ').redirectUri()).to.equal(null);
  });

  it('warns at boot when an SSO-only organisation cannot be reached over HTTPS', async () => {
    const slug = (await db.organization.findUnique({ where: { id: orgA } })).slug;
    await svc.save(orgA, admin(orgA), input());
    const warning = () => ssoOnlyWithoutHttpsWarning(db, null);
    // SSO saved but off: nothing to warn about.
    expect(await warning()).to.equal(null);
    await db.ssoConfig.update({
      where: { organizationId: orgA },
      data: { enabled: true, localPasswords: true },
    });
    // Local passwords still work, so nobody is locked out.
    expect(await warning()).to.equal(null);
    await db.ssoConfig.update({ where: { organizationId: orgA }, data: { localPasswords: false } });
    const text = await warning();
    expect(text)
      .to.include(slug)
      .and.match(/XENON_PUBLIC_URL/)
      .and.match(/break-glass/);
    expect(await ssoOnlyWithoutHttpsWarning(db, 'http://hub.example.com')).to.include(slug);
    // Where sign-in with Entra works, there is nothing to say.
    expect(await ssoOnlyWithoutHttpsWarning(db, 'https://hub.example.com')).to.equal(null);
    expect(await ssoOnlyWithoutHttpsWarning(db, 'http://localhost:4723')).to.equal(null);
  });

  describe('what must be tested again', () => {
    /** Saved, tested and enabled, as an organisation runs SSO. */
    async function enabled() {
      await svc.save(orgA, admin(orgA), input());
      await svc.markTested(orgA);
      await svc.enable(orgA, admin(orgA));
      expect((await svc.get(orgA))!.enabled).to.equal(true);
    }
    const after = async (over: Record<string, unknown>) => {
      await svc.save(orgA, admin(orgA), input({ clientSecret: undefined, ...over }));
      const v = (await svc.get(orgA))!;
      return { tested: v.testedAt !== null, enabled: v.enabled };
    };

    it('a changed client id clears the test and turns SSO off', async () => {
      await enabled();
      expect(await after({ clientId: 'client-2' })).to.deep.equal({
        tested: false,
        enabled: false,
      });
    });

    it('a changed role map clears the test and turns SSO off', async () => {
      for (const roleMap of [
        { 'group-1': 'viewer' },
        { 'group-1': 'engineer', 'group-2': 'org_admin' },
        { 'group-9': 'engineer' },
        {},
      ]) {
        await db.ssoConfig.deleteMany({});
        await enabled();
        expect(await after({ roleMap }), JSON.stringify(roleMap)).to.deep.equal({
          tested: false,
          enabled: false,
        });
      }
    });

    it('the same role map in another order, and the other settings, keep it on', async () => {
      await svc.save(orgA, admin(orgA), input({ roleMap: { a: 'viewer', b: 'engineer' } }));
      await svc.markTested(orgA);
      await svc.enable(orgA, admin(orgA));
      expect(await after({ roleMap: { b: 'engineer', a: 'viewer' } })).to.deep.equal({
        tested: true,
        enabled: true,
      });
      for (const over of [{ sessionMaxMinutes: 60 }, { apiKeyMaxDays: 30 }]) {
        expect(await after({ roleMap: { a: 'viewer', b: 'engineer' }, ...over })).to.deep.equal({
          tested: true,
          enabled: true,
        });
      }
    });
  });

  it('enable requires a successful test, and a changed tenant clears it', async () => {
    await svc.save(orgA, admin(orgA), input());
    expect(await code(svc.enable(orgA, admin(orgA)))).to.equal('not_tested');
    await svc.markTested(orgA);
    await svc.enable(orgA, admin(orgA));
    expect((await svc.get(orgA))!.enabled).to.equal(true);
    expect(
      (await svc.findByOrgSlug((await db.organization.findUnique({ where: { id: orgA } })).slug))!
        .orgId,
    ).to.equal(orgA);
    // Same tenant, same secret: still enabled and tested.
    await svc.save(orgA, admin(orgA), input({ clientSecret: undefined }));
    expect((await svc.get(orgA))!.enabled).to.equal(true);
    await svc.disable(orgA, admin(orgA));
    expect((await svc.get(orgA))!.enabled).to.equal(false);
  });

  it('turning local passwords off requires a break-glass admin', async () => {
    expect(await code(svc.save(orgA, admin(orgA), input({ localPasswords: false })))).to.equal(
      'no_break_glass',
    );
    const user = await db.user.create({
      data: { email: `bg-${randomUUID()}@x.io`, name: 'BG', passwordHash: 'scrypt$1$1$1$s$h' },
    });
    await db.membership.create({
      data: { userId: user.id, organizationId: orgA, role: 'org_admin', breakGlass: true },
    });
    const v = await svc.save(orgA, admin(orgA), input({ localPasswords: false }));
    expect(v.localPasswords).to.equal(false);
    // A break-glass account without a password does not count.
    await db.user.update({ where: { id: user.id }, data: { passwordHash: null } });
    expect(
      await code(
        svc.save(orgA, admin(orgA), input({ clientSecret: undefined, localPasswords: false })),
      ),
    ).to.equal('no_break_glass');
  });

  it('every change is audited without the secret', async () => {
    await svc.save(orgA, admin(orgA), input());
    await svc.markTested(orgA);
    await svc.enable(orgA, admin(orgA));
    await svc.disable(orgA, admin(orgA));
    expect(audit.map((e) => e.action)).to.deep.equal(['sso.update', 'sso.enable', 'sso.disable']);
    expect(audit.every((e) => e.orgId === orgA && e.actor.id === 'admin-1')).to.equal(true);
    expect(JSON.stringify(audit)).to.not.contain(CLIENT_SECRET);
    expect(JSON.stringify(audit)).to.not.contain('wxyz');
  });
});
