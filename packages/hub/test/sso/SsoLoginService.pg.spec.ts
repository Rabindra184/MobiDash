/** The Entra sign-in flow (start, callback, denials) against a real Postgres and a fake Entra. */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { secretsFromEnv } from '../../src/ai/secrets';
import { sha256Hex } from '../../src/auth/secrets';
import { UserSessionService } from '../../src/auth/UserSessionService';
import { SsoConfigService } from '../../src/sso/SsoConfigService';
import { SsoDenied, SsoLoginService } from '../../src/sso/SsoLoginService';
import { FAKE_CLIENT_ID, FakeEntra } from '../support/FakeEntra';
import type { IssueOptions } from '../support/FakeEntra';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const SECRET_KEY = 'y'.repeat(40);
const CLIENT_SECRET = 'fake-client-secret-value-4321';
const CODE = 'auth-code-from-entra-abc123';
const OTHER_TENANT = '99999999-8888-7777-6666-555555555555';
const ROLE_MAP = {
  'Xenon.Admin': 'org_admin',
  'Xenon.Engineer': 'engineer',
  'Xenon.Viewer': 'viewer',
} as const;

(TEST_DATABASE_URL ? describe : describe.skip)('SsoLoginService (real Postgres)', function () {
  this.timeout(60_000);
  let testDb: TestDb;
  let db: any;
  let entra: FakeEntra;
  let base: string;
  let audit: any[];
  let secrets: ReturnType<typeof secretsFromEnv>;
  let configs: SsoConfigService;
  let sessions: UserSessionService;
  let svc: SsoLoginService;
  let orgA: string;
  let slugA: string;
  let orgB: string;

  const make = (publicUrl: string | null = 'https://hub.example.com') =>
    new SsoLoginService({
      db,
      config: configs,
      sessions,
      publicUrl,
      audit: { record: async (e: any) => void audit.push(e) },
      authorityBase: base,
    });

  async function configure(orgId: string, over: Record<string, unknown> = {}) {
    await db.ssoConfig.create({
      data: {
        organizationId: orgId,
        tenantId: entra.tenantId,
        clientId: FAKE_CLIENT_ID,
        clientSecretEnc: secrets.seal(CLIENT_SECRET, orgId),
        clientSecretHint: '4321',
        roleMap: ROLE_MAP,
        enabled: true,
        sessionMaxMinutes: 60,
        testedAt: new Date(),
        ...over,
      },
    });
  }

  const userCount = () => db.user.count();
  const sessionCount = () => db.userSession.count();

  /** Starts a sign-in and answers the callback as Entra would, with a token carrying `claims`. */
  async function signIn(
    claims: Record<string, unknown>,
    opts: { issue?: IssueOptions; service?: SsoLoginService; cookie?: string | null } = {},
  ) {
    const s = opts.service ?? svc;
    const started = await s.start({ orgSlug: slugA });
    const url = new URL(started.redirectUrl);
    const state = url.searchParams.get('state')!;
    const nonce = url.searchParams.get('nonce')!;
    entra.nextIdToken = await entra.issue({ nonce, ...claims }, opts.issue);
    const code = entra.authorize(started.redirectUrl);
    const result = await s.finish({
      state,
      code,
      bindingCookie:
        opts.cookie === null ? undefined : (opts.cookie ?? started.bindingCookie.value),
      ip: '10.0.0.7',
      userAgent: 'mocha',
    });
    return {
      result,
      state,
      code,
      binding: started.bindingCookie.value,
      idToken: entra.nextIdToken,
    };
  }

  const person = (over: Record<string, unknown> = {}) => ({
    oid: randomUUID(),
    email: `Person.${randomUUID().slice(0, 8)}@Contoso.com`,
    name: 'A Person',
    roles: ['Xenon.Engineer'],
    ...over,
  });

  before(async () => {
    testDb = createTestDb('sso_login');
    db = testDb.db;
    entra = new FakeEntra();
    base = (await entra.start()).baseUrl;
    secrets = secretsFromEnv({ XENON_SECRETS_KEY: SECRET_KEY } as any);
  });
  after(async () => {
    await entra.stop();
    await testDb.drop();
  });
  beforeEach(async () => {
    audit = [];
    entra.nextIdToken = null;
    entra.lastTokenRequest = null;
    entra.clientSecret = CLIENT_SECRET;
    await db.userSession.deleteMany({});
    await db.userIdentity.deleteMany({});
    await db.membership.deleteMany({});
    await db.user.deleteMany({});
    await db.ssoLoginState.deleteMany({});
    await db.ssoConfig.deleteMany({});
    orgA = `a_${randomUUID()}`;
    slugA = `a-${randomUUID()}`;
    orgB = `b_${randomUUID()}`;
    await db.organization.create({ data: { id: orgA, name: 'A', slug: slugA } });
    await db.organization.create({ data: { id: orgB, name: 'B', slug: `b-${randomUUID()}` } });
    configs = new SsoConfigService(
      db,
      secrets,
      'https://hub.example.com',
      undefined,
      undefined,
      base,
    );
    sessions = new UserSessionService(db);
    await configure(orgA);
    svc = make();
  });

  describe('start', () => {
    it('redirects to the tenant with PKCE, a nonce and the callback, and stores only hashes', async () => {
      const s = await svc.start({ orgSlug: slugA, loginHint: 'p@contoso.com' });
      const url = new URL(s.redirectUrl);
      expect(url.origin + url.pathname).to.equal(`${base}/${entra.tenantId}/oauth2/v2.0/authorize`);
      expect(url.searchParams.get('client_id')).to.equal(FAKE_CLIENT_ID);
      expect(url.searchParams.get('redirect_uri')).to.equal(
        'https://hub.example.com/xenon/api/v1/auth/sso/callback',
      );
      expect(url.searchParams.get('code_challenge_method')).to.equal('S256');
      expect(url.searchParams.get('login_hint')).to.equal('p@contoso.com');
      expect(s.bindingCookie.name).to.equal('xenon_sso_bind');
      expect(s.bindingCookie.maxAgeS).to.equal(600);
      const state = url.searchParams.get('state')!;
      const rows = await db.ssoLoginState.findMany();
      expect(rows).to.have.length(1);
      expect(rows[0].id).to.equal(sha256Hex(state));
      expect(rows[0].bindingHash).to.equal(sha256Hex(s.bindingCookie.value));
      expect(rows[0].organizationId).to.equal(orgA);
      expect(rows[0].mode).to.equal('login');
      const ttl = rows[0].expiresAt.getTime() - Date.now();
      expect(ttl).to.be.within(590_000, 600_000);
    });

    it('finds the organisation whatever the case of the slug in the link', async () => {
      const s = await svc.start({ orgSlug: slugA.toUpperCase() });
      expect(new URL(s.redirectUrl).searchParams.get('state')).to.be.a('string');
      expect((await db.ssoLoginState.findFirst()).organizationId).to.equal(orgA);
    });

    it('unknown slug, SSO-off organisation and a non-https public URL are the same unavailable', async () => {
      const reason = async (p: Promise<unknown>) => {
        try {
          await p;
        } catch (e) {
          expect(e).to.be.instanceOf(SsoDenied);
          return (e as SsoDenied).reason;
        }
        return 'none';
      };
      expect(await reason(svc.start({ orgSlug: 'no-such-org' }))).to.equal('unavailable');
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { enabled: false } });
      expect(await reason(svc.start({ orgSlug: slugA }))).to.equal('unavailable');
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { enabled: true } });
      expect(await reason(make('http://hub.example.com').start({ orgSlug: slugA }))).to.equal(
        'unavailable',
      );
      expect(await reason(make(null).start({ orgSlug: slugA }))).to.equal('unavailable');
      expect(await db.ssoLoginState.count()).to.equal(0);
    });
  });

  it('a valid sign-in creates the user, identity, sso membership and a session capped at the SSO maximum', async () => {
    const p = person({ roles: ['Xenon.Admin'] });
    const before = Date.now();
    const { result, code } = await signIn(p);
    expect(result.kind).to.equal('session');
    if (result.kind !== 'session') return;
    expect(result.orgId).to.equal(orgA);
    // sessionMaxMinutes is 60 for this organisation.
    expect(result.expiresAt.getTime()).to.be.within(before + 3_590_000, Date.now() + 3_600_000);

    const user = await db.user.findUnique({ where: { email: p.email.toLowerCase() } });
    expect(user).to.not.equal(null);
    expect(user.status).to.equal('active');
    expect(user.passwordHash).to.equal(null);
    expect(user.platformAdmin).to.equal(false);
    expect(user.name).to.equal('A Person');
    const identity = await db.userIdentity.findUnique({
      where: { tenantId_oid: { tenantId: entra.tenantId, oid: p.oid } },
    });
    expect(identity.userId).to.equal(user.id);
    expect(identity.organizationId).to.equal(orgA);
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
    });
    expect(m.role).to.equal('org_admin');
    expect(m.source).to.equal('sso');
    expect(m.breakGlass).to.equal(false);

    const principal = await sessions.verify(result.token);
    expect(principal?.actor.id).to.equal(user.id);
    expect(principal?.role).to.equal('org_admin');
    expect(principal?.platformAdmin).to.equal(false);
    expect(result.csrfToken).to.be.a('string').with.length.greaterThan(20);
    // The code went to the token endpoint with the PKCE verifier and the stored secret.
    expect(entra.lastTokenRequest!.get('code')).to.equal(code);
    expect(entra.lastTokenRequest!.get('client_secret')).to.equal(CLIENT_SECRET);
    expect(entra.lastTokenRequest!.get('code_verifier')).to.be.a('string');
  });

  it('second sign-in finds the user by oid and updates the role from the claim', async () => {
    const p = person({ roles: ['Xenon.Admin'] });
    await signIn(p);
    // A new email in Entra is not a new person: the oid is the key.
    const { result } = await signIn({
      ...p,
      email: 'renamed@contoso.com',
      roles: ['Xenon.Viewer'],
    });
    expect(result.kind).to.equal('session');
    expect(await userCount()).to.equal(1);
    const user = await db.user.findFirst();
    expect(user.email).to.equal(p.email.toLowerCase());
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
    });
    expect(m.role).to.equal('viewer');
    expect(m.source).to.equal('sso');
    expect((await sessions.verify((result as any).token))?.role).to.equal('viewer');
  });

  it('several roles give the highest; unknown roles only or no roles claim are denied', async () => {
    const r1 = await signIn(
      person({ roles: ['Xenon.Viewer', 'Something.Else', 'Xenon.Engineer'] }),
    );
    expect(r1.result.kind).to.equal('session');
    expect((await sessions.verify((r1.result as any).token))?.role).to.equal('engineer');
    const r2 = await signIn(person({ roles: ['Xenon.Superuser', 'platform_admin'] }));
    expect(r2.result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    const p3 = person();
    delete (p3 as any).roles;
    const r3 = await signIn(p3);
    expect(r3.result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    expect(await userCount()).to.equal(1);
  });

  it('a role map naming platform_admin never makes a platform admin', async () => {
    await db.ssoConfig.update({
      where: { organizationId: orgA },
      data: { roleMap: { 'Xenon.Root': 'platform_admin' } },
    });
    const { result } = await signIn(person({ roles: ['Xenon.Root'] }));
    expect(result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    expect(await db.user.count({ where: { platformAdmin: true } })).to.equal(0);
  });

  it('no mapped role is denied and creates nothing', async () => {
    const users = await userCount();
    const { result } = await signIn(person({ roles: [] }));
    expect(result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    expect(await userCount()).to.equal(users);
    expect(await db.userIdentity.count()).to.equal(0);
    expect(await db.membership.count()).to.equal(0);
    expect(await sessionCount()).to.equal(0);
  });

  it('role removed for an existing SSO user revokes their sessions in that org and deletes their sso membership but not local ones', async () => {
    const p = person();
    const first = await signIn(p);
    const user = await db.user.findFirst();
    // The same person is also a local member of another organisation, with a session there.
    await db.membership.create({
      data: { userId: user.id, organizationId: orgB, role: 'engineer', source: 'local' },
    });
    const inB = await sessions.create(user.id, orgB, { method: 'password' });

    const { result } = await signIn({ ...p, roles: [] });
    expect(result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    expect(await sessions.verify((first.result as any).token)).to.equal(null);
    const revoked = await db.userSession.findFirst({
      where: { userId: user.id, organizationId: orgA },
    });
    expect(revoked.revokedAt).to.not.equal(null);
    expect(
      await db.membership.findUnique({
        where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
      }),
    ).to.equal(null);
    // Organisation B is untouched.
    expect((await sessions.verify(inB.token))?.orgId).to.equal(orgB);
    const mB = await db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgB } },
    });
    expect(mB.role).to.equal('engineer');
    // The identity stays, so a restored role finds the same user again.
    expect(await db.userIdentity.count({ where: { userId: user.id } })).to.equal(1);
    const again = await signIn(p);
    expect(again.result.kind).to.equal('session');
    expect(await userCount()).to.equal(1);
  });

  describe('membership changes SSO makes, as the members page would', () => {
    const memberEvents = () =>
      audit.filter((e) => /^member\./.test(e.action)).map((e) => ({ action: e.action, ...e }));

    /** Pool and team rows of `userId` in `orgId` (and one of each in org B for contrast). */
    async function poolAndTeam(userId: string) {
      const rows: Array<{ pool: string; team: string }> = [];
      for (const orgId of [orgA, orgB]) {
        const pool = await db.devicePool.create({
          data: { organizationId: orgId, name: `prod-phones-${randomUUID().slice(0, 6)}` },
        });
        const team = await db.team.create({
          data: { organizationId: orgId, name: `team-${randomUUID().slice(0, 6)}` },
        });
        await db.devicePoolMember.create({
          data: { poolId: pool.id, actorType: 'user', actorId: userId },
        });
        await db.teamMember.create({
          data: { teamId: team.id, actorType: 'user', actorId: userId },
        });
        rows.push({ pool: pool.id, team: team.id });
      }
      return rows;
    }

    it("a role lost in Entra takes the person off the organisation's pools and teams, and coming back grants none", async () => {
      const p = person();
      await signIn(p);
      const user = await db.user.findFirst();
      // Org B keeps its own rows: it is not SSO's to change.
      await db.membership.create({
        data: { userId: user.id, organizationId: orgB, role: 'engineer', source: 'local' },
      });
      const [inA, inB] = await poolAndTeam(user.id);
      expect((await signIn({ ...p, roles: [] })).result).to.deep.equal({
        kind: 'denied',
        reason: 'no_role',
      });
      const where = { actorType: 'user', actorId: user.id };
      expect(await db.devicePoolMember.count({ where: { ...where, poolId: inA.pool } })).to.equal(
        0,
      );
      expect(await db.teamMember.count({ where: { ...where, teamId: inA.team } })).to.equal(0);
      expect(await db.devicePoolMember.count({ where: { ...where, poolId: inB.pool } })).to.equal(
        1,
      );
      expect(await db.teamMember.count({ where: { ...where, teamId: inB.team } })).to.equal(1);
      // Months later Entra gives a role again: a new membership with no pool or team.
      expect((await signIn({ ...p, roles: ['Xenon.Viewer'] })).result.kind).to.equal('session');
      expect(await db.devicePoolMember.count({ where: { ...where, poolId: inA.pool } })).to.equal(
        0,
      );
      expect(await db.teamMember.count({ where: { ...where, teamId: inA.team } })).to.equal(0);
    });

    it('audits the join, the role change and the removal Entra caused', async () => {
      const p = person({ roles: ['Xenon.Engineer'] });
      await signIn(p);
      const user = await db.user.findFirst();
      await signIn({ ...p, roles: ['Xenon.Engineer'] }); // no change: nothing to audit
      await signIn({ ...p, roles: ['Xenon.Admin'] });
      await signIn({ ...p, roles: [] });
      await signIn({ ...p, roles: [] }); // already gone: nothing to audit
      await signIn({ ...p, roles: ['Xenon.Viewer'] });
      const events = memberEvents();
      expect(events.map((e) => e.action)).to.deep.equal([
        'member.join',
        'member.role_change',
        'member.remove',
        'member.join',
      ]);
      for (const e of events) {
        expect(e.orgId).to.equal(orgA);
        expect(e.target).to.deep.equal({ type: 'user', id: user.id });
        expect(e.actor).to.deep.equal({ type: 'user', id: user.id });
        expect(e.outcome).to.equal('success');
        expect(e.detail.source).to.equal('sso');
      }
      expect(events[0].detail).to.deep.include({ role: 'engineer' });
      expect(events[1].detail).to.deep.include({ role: 'org_admin', from: 'engineer' });
      expect(events[2].detail).to.deep.include({ role: 'org_admin' });
      expect(events[3].detail).to.deep.include({ role: 'viewer' });
    });

    it('a linked person given a role in a second organisation joins it, audited', async () => {
      const p = person();
      await signIn(p);
      const user = await db.user.findFirst();
      // The membership was removed on the members page; the next sign-in creates it again.
      await db.membership.deleteMany({ where: { userId: user.id } });
      audit = [];
      expect((await signIn(p)).result.kind).to.equal('session');
      expect(memberEvents().map((e) => e.action)).to.deep.equal(['member.join']);
    });

    it('a denial records no membership event', async () => {
      await signIn(person({ roles: [] }));
      expect(memberEvents()).to.deep.equal([]);
    });
  });

  it('role removed leaves a local membership and its sessions in that organisation, and the claim never rewrites it', async () => {
    const p = person({ roles: ['Xenon.Viewer'] });
    await signIn(p);
    const user = await db.user.findFirst();
    await db.membership.update({
      where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
      data: { source: 'local', role: 'org_admin' },
    });
    // A mapped role does not rewrite a membership the organisation manages itself.
    const ok = await signIn(p);
    expect(ok.result.kind).to.equal('session');
    expect((await sessions.verify((ok.result as any).token))?.role).to.equal('org_admin');
    // No mapped role: denied, but the local membership stays and so do its sessions: nothing of
    // SSO's was removed.
    const { result } = await signIn({ ...p, roles: [] });
    expect(result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
    expect((await sessions.verify((ok.result as any).token))?.orgId).to.equal(orgA);
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
    });
    expect(m.role).to.equal('org_admin');
    expect(m.source).to.equal('local');
  });

  it('email held by an unlinked local user is denied email_taken, nothing created (also with different case)', async () => {
    const local = await db.user.create({
      data: { email: 'pat@contoso.com', name: 'Pat', passwordHash: 'scrypt$1$1$1$s$h' },
    });
    await db.membership.create({
      data: { userId: local.id, organizationId: orgA, role: 'viewer' },
    });
    for (const email of ['pat@contoso.com', 'PAT@Contoso.COM']) {
      const { result } = await signIn(person({ email, roles: ['Xenon.Admin'] }));
      expect(result, email).to.deep.equal({ kind: 'denied', reason: 'email_taken' });
    }
    // The same address can also arrive as preferred_username.
    const viaUpn = person({ roles: ['Xenon.Admin'], preferred_username: 'Pat@contoso.com' });
    delete (viaUpn as any).email;
    expect((await signIn(viaUpn)).result).to.deep.equal({ kind: 'denied', reason: 'email_taken' });
    expect(await userCount()).to.equal(1);
    expect(await db.userIdentity.count()).to.equal(0);
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: local.id, organizationId: orgA } },
    });
    expect(m.role).to.equal('viewer');
    expect(await sessionCount()).to.equal(0);
  });

  it('no email claim is denied no_email', async () => {
    const p = person({ preferred_username: 'not-an-address' });
    delete (p as any).email;
    expect((await signIn(p)).result).to.deep.equal({ kind: 'denied', reason: 'no_email' });
    const q = person();
    delete (q as any).email;
    expect((await signIn(q)).result).to.deep.equal({ kind: 'denied', reason: 'no_email' });
    expect(await userCount()).to.equal(0);
  });

  it('a preferred_username that looks like an address is the email, case-folded', async () => {
    const p = person({ preferred_username: 'Jo.Doe@Contoso.com' });
    delete (p as any).email;
    expect((await signIn(p)).result.kind).to.equal('session');
    expect(await db.user.findUnique({ where: { email: 'jo.doe@contoso.com' } })).to.not.equal(null);
  });

  it('disabled user is denied', async () => {
    const p = person();
    await signIn(p);
    await db.user.updateMany({ data: { status: 'disabled' } });
    const sessionsBefore = await sessionCount();
    const { result } = await signIn({ ...p, roles: ['Xenon.Admin'] });
    expect(result).to.deep.equal({ kind: 'denied', reason: 'user_disabled' });
    expect(await sessionCount()).to.equal(sessionsBefore);
    const m = await db.membership.findFirst({ where: { organizationId: orgA } });
    expect(m.role).to.equal('engineer');
  });

  it('a disabled linked user with no role is denied user_disabled and nothing is changed', async () => {
    const p = person();
    const first = await signIn(p);
    const user = await db.user.findFirst();
    await db.user.update({ where: { id: user.id }, data: { status: 'disabled' } });
    const { result } = await signIn({ ...p, roles: [] });
    expect(result).to.deep.equal({ kind: 'denied', reason: 'user_disabled' });
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
    });
    expect(m).to.deep.include({ role: 'engineer', source: 'sso' });
    const s = await db.userSession.findUnique({
      where: { tokenHash: sha256Hex((first.result as any).token) },
    });
    expect(s.revokedAt).to.equal(null);
  });

  describe('break-glass memberships', () => {
    /** An SSO-created user whose membership an org admin then flagged break-glass. */
    async function breakGlassUser() {
      const p = person({ roles: ['Xenon.Admin'] });
      await signIn(p);
      const user = await db.user.findFirst();
      await db.membership.update({
        where: { userId_organizationId: { userId: user.id, organizationId: orgA } },
        data: { breakGlass: true },
      });
      await db.user.update({
        where: { id: user.id },
        data: { passwordHash: 'scrypt$1$1$1$s$h' },
      });
      const password = await sessions.create(user.id, orgA, { method: 'password' });
      return { p, user, password };
    }
    const membershipOf = (userId: string) =>
      db.membership.findUnique({
        where: { userId_organizationId: { userId, organizationId: orgA } },
      });

    it('no role in Entra keeps a break-glass membership, its role and its sessions', async () => {
      const { p, user, password } = await breakGlassUser();
      const { result } = await signIn({ ...p, roles: [] });
      expect(result).to.deep.equal({ kind: 'denied', reason: 'no_role' });
      expect(await membershipOf(user.id)).to.deep.include({
        role: 'org_admin',
        source: 'sso',
        breakGlass: true,
      });
      expect((await sessions.verify(password.token))?.role).to.equal('org_admin');
      expect(
        await db.userSession.count({ where: { userId: user.id, revokedAt: { not: null } } }),
      ).to.equal(0);
    });

    it('a role claim never changes a break-glass membership', async () => {
      const { p, user } = await breakGlassUser();
      const { result } = await signIn({ ...p, roles: ['Xenon.Viewer'] });
      expect(result.kind).to.equal('session');
      expect((await sessions.verify((result as any).token))?.role).to.equal('org_admin');
      expect(await membershipOf(user.id)).to.deep.include({ role: 'org_admin', breakGlass: true });
    });
  });

  /**
   * A service whose sign-in transactions all read "no identity" before any of them goes on, so a
   * first sign-in race happens every time. Each code answers with its own token (its own nonce).
   */
  function racingService(tokens: Record<string, string>) {
    let transactions = 0;
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction') return target[prop];
        return (fn: (tx: any) => Promise<unknown>) => {
          transactions++;
          return target.$transaction((tx: any) =>
            fn(
              new Proxy(tx, {
                get(t, p) {
                  if (p !== 'userIdentity') return t[p];
                  return {
                    create: (args: any) => t.userIdentity.create(args),
                    findUnique: async (args: any) => {
                      const found = await t.userIdentity.findUnique(args);
                      if (arrived < 2 && ++arrived === 2) release();
                      await bothRead;
                      return found;
                    },
                  };
                },
              }),
            ),
          );
        };
      },
    });
    const service = new SsoLoginService({
      db: racing,
      config: configs,
      sessions,
      publicUrl: 'https://hub.example.com',
      authorityBase: base,
      fetchFn: (async (_url: string, init: any) => {
        const code = new URLSearchParams(String(init.body)).get('code')!;
        return new Response(JSON.stringify({ id_token: tokens[code] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    return { service, transactions: () => transactions };
  }

  /** Two sign-ins started in two tabs, each answered with a token for `claimsOf(i)`. */
  async function twoTabs(claimsOf: (i: number) => Record<string, unknown>) {
    const tokens: Record<string, string> = {};
    const race = racingService(tokens);
    const tabs = [];
    for (const i of [0, 1]) {
      const started = await race.service.start({ orgSlug: slugA });
      const url = new URL(started.redirectUrl);
      const code = `code-tab-${i}`;
      tokens[code] = await entra.issue({ ...claimsOf(i), nonce: url.searchParams.get('nonce') });
      tabs.push({
        state: url.searchParams.get('state')!,
        code,
        bindingCookie: started.bindingCookie.value,
      });
    }
    const results = await Promise.all(tabs.map((t) => race.service.finish(t)));
    return { results, transactions: race.transactions() };
  }

  it('the same new person signing in from two tabs at once gets two sessions and one user', async () => {
    // The second transaction runs into the first's user row (a unique violation) and must decide
    // again, finding the identity, rather than answer email_taken.
    const p = person();
    const { results, transactions } = await twoTabs(() => p);
    expect(results.map((r) => r.kind)).to.deep.equal(['session', 'session']);
    // Two first attempts and the loser's second one.
    expect(transactions).to.equal(3);
    expect(await userCount()).to.equal(1);
    expect(await db.userIdentity.count()).to.equal(1);
    expect(await db.membership.count({ where: { organizationId: orgA } })).to.equal(1);
    expect(await db.ssoLoginState.count({ where: { usedAt: null } })).to.equal(0);
  });

  it('two different people racing for one address: the loser is email_taken', async () => {
    const email = `shared-${randomUUID().slice(0, 8)}@contoso.com`;
    const { results, transactions } = await twoTabs(() => person({ email }));
    expect(transactions).to.equal(3);
    expect(results.map((r) => r.kind).sort()).to.deep.equal(['denied', 'session']);
    expect(results.find((r) => r.kind === 'denied')).to.deep.equal({
      kind: 'denied',
      reason: 'email_taken',
    });
    expect(await userCount()).to.equal(1);
    expect(await db.userIdentity.count()).to.equal(1);
    expect(await db.ssoLoginState.count({ where: { usedAt: null } })).to.equal(0);
  });

  it('state is single use', async () => {
    const p = person();
    const { result, state, binding } = await signIn(p);
    expect(result.kind).to.equal('session');
    const again = await svc.finish({ state, code: CODE, bindingCookie: binding });
    expect(again).to.deep.equal({ kind: 'denied', reason: 'bad_state' });
    expect(await sessionCount()).to.equal(1);
  });

  it('concurrent callbacks with one state never give more than one session', async () => {
    const started = await svc.start({ orgSlug: slugA });
    const url = new URL(started.redirectUrl);
    entra.nextIdToken = await entra.issue({
      ...person(),
      nonce: url.searchParams.get('nonce'),
    });
    const args = {
      state: url.searchParams.get('state')!,
      code: entra.authorize(started.redirectUrl),
      bindingCookie: started.bindingCookie.value,
    };
    const results = await Promise.all([svc.finish(args), svc.finish(args), svc.finish(args)]);
    // Entra redeems the code once, and each callback exchanges it before spending the state, so a
    // callback whose exchange was refused may spend the state first: then nobody is signed in
    // and the browser starts again. Never two sessions, and never a session without the state.
    const sessionsMade = results.filter((r) => r.kind === 'session');
    expect(sessionsMade).to.have.length.at.most(1);
    for (const r of results.filter((x) => x.kind !== 'session')) {
      expect(['bad_state', 'bad_token']).to.include((r as any).reason);
    }
    expect(await sessionCount()).to.equal(sessionsMade.length);
    expect(await userCount()).to.equal(sessionsMade.length);
    expect(await db.ssoLoginState.count({ where: { usedAt: null } })).to.equal(0);
  });

  it('expired state is refused', async () => {
    const started = await svc.start({ orgSlug: slugA });
    const url = new URL(started.redirectUrl);
    entra.nextIdToken = await entra.issue({ ...person(), nonce: url.searchParams.get('nonce') });
    await db.ssoLoginState.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const r = await svc.finish({
      state: url.searchParams.get('state')!,
      code: CODE,
      bindingCookie: started.bindingCookie.value,
    });
    expect(r).to.deep.equal({ kind: 'denied', reason: 'bad_state' });
    expect(entra.lastTokenRequest).to.equal(null);
    expect(await userCount()).to.equal(0);
  });

  it('missing or wrong binding cookie is refused', async () => {
    const started = await svc.start({ orgSlug: slugA });
    const url = new URL(started.redirectUrl);
    const state = url.searchParams.get('state')!;
    entra.nextIdToken = await entra.issue({ ...person(), nonce: url.searchParams.get('nonce') });
    entra.lastTokenRequest = null;
    for (const bindingCookie of [
      undefined,
      '',
      'x'.repeat(43),
      started.bindingCookie.value + 'x',
    ]) {
      const r = await svc.finish({ state, code: CODE, bindingCookie });
      expect(r, String(bindingCookie)).to.deep.equal({ kind: 'denied', reason: 'bad_state' });
    }
    // Nothing was exchanged, and the attempts did not spend the state of the real browser.
    expect(entra.lastTokenRequest).to.equal(null);
    const r = await svc.finish({
      state,
      code: entra.authorize(started.redirectUrl),
      bindingCookie: started.bindingCookie.value,
    });
    expect(r.kind).to.equal('session');
  });

  it('an unknown or malformed state is refused', async () => {
    for (const state of [undefined, '', 'nope', 'x'.repeat(5000)]) {
      const r = await svc.finish({ state, code: CODE, bindingCookie: 'b' });
      expect(r).to.deep.equal({ kind: 'denied', reason: 'bad_state' });
    }
  });

  it('error=access_denied gives cancelled', async () => {
    const started = await svc.start({ orgSlug: slugA });
    const state = new URL(started.redirectUrl).searchParams.get('state')!;
    const r = await svc.finish({
      state,
      error: 'access_denied',
      bindingCookie: started.bindingCookie.value,
    });
    expect(r).to.deep.equal({ kind: 'denied', reason: 'cancelled' });
    const row = await db.ssoLoginState.findUnique({ where: { id: sha256Hex(state) } });
    expect(row.usedAt).to.not.equal(null);
    const denied = audit.filter((e) => e.action === 'auth.sso.denied');
    expect(denied).to.have.length(1);
    expect(denied[0].orgId).to.equal(orgA);
    expect(denied[0].detail).to.deep.equal({ reason: 'cancelled' });
    // Without a usable state, and with Entra's own error text, still cancelled and never a throw.
    expect(await svc.finish({ error: 'AADSTS50105: not assigned' })).to.deep.equal({
      kind: 'denied',
      reason: 'cancelled',
    });
    expect(JSON.stringify(audit)).to.not.include('AADSTS');
  });

  it("another tenant's token gives wrong_tenant", async () => {
    // A token of another directory: its own issuer and tid.
    const a = await signIn(person({ tid: OTHER_TENANT }), {
      issue: { issuer: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0` },
    });
    expect(a.result).to.deep.equal({ kind: 'denied', reason: 'wrong_tenant' });
    // Our issuer but another tid (a multi-tenant app's token that lies in one claim).
    const b = await signIn(person({ tid: OTHER_TENANT }));
    expect(b.result).to.deep.equal({ kind: 'denied', reason: 'wrong_tenant' });
    expect(await userCount()).to.equal(0);
    expect(await sessionCount()).to.equal(0);
  });

  it('a token that fails verification is bad_token and spends the state', async () => {
    const cases: Array<{ claims?: Record<string, unknown>; issue?: IssueOptions }> = [
      { issue: { signWithOtherKey: true } },
      { issue: { audience: 'another-client' } },
      { claims: { nonce: 'not-the-nonce' } },
      { issue: { expiresAt: Math.floor(Date.now() / 1000) - 3600 } },
    ];
    for (const c of cases) {
      const r = await signIn({ ...person(), ...(c.claims ?? {}) }, { issue: c.issue });
      expect(r.result, JSON.stringify(c)).to.deep.equal({ kind: 'denied', reason: 'bad_token' });
      const row = await db.ssoLoginState.findUnique({ where: { id: sha256Hex(r.state) } });
      expect(row.usedAt).to.not.equal(null);
    }
    // Entra refuses the code.
    const started = await svc.start({ orgSlug: slugA });
    entra.nextIdToken = null;
    const r = await svc.finish({
      state: new URL(started.redirectUrl).searchParams.get('state')!,
      code: entra.authorize(started.redirectUrl),
      bindingCookie: started.bindingCookie.value,
    });
    expect(r).to.deep.equal({ kind: 'denied', reason: 'bad_token' });
    // A callback with no code at all.
    const s2 = await svc.start({ orgSlug: slugA });
    const r2 = await svc.finish({
      state: new URL(s2.redirectUrl).searchParams.get('state')!,
      bindingCookie: s2.bindingCookie.value,
    });
    expect(r2).to.deep.equal({ kind: 'denied', reason: 'bad_token' });
    expect(await userCount()).to.equal(0);
  });

  it('a code Entra would not redeem for this sign-in is bad_token and creates nobody', async () => {
    // A code issued to another start (its PKCE challenge is not this state's verifier).
    const other = await svc.start({ orgSlug: slugA });
    const stolen = entra.authorize(other.redirectUrl);
    const mine = await svc.start({ orgSlug: slugA });
    const url = new URL(mine.redirectUrl);
    entra.nextIdToken = await entra.issue({ ...person(), nonce: url.searchParams.get('nonce') });
    const r1 = await svc.finish({
      state: url.searchParams.get('state')!,
      code: stolen,
      bindingCookie: mine.bindingCookie.value,
    });
    expect(r1).to.deep.equal({ kind: 'denied', reason: 'bad_token' });
    // The stored secret is not the app registration's.
    entra.clientSecret = 'rotated-in-entra-not-in-xenon';
    const r2 = await signIn(person());
    expect(r2.result).to.deep.equal({ kind: 'denied', reason: 'bad_token' });
    expect(await userCount()).to.equal(0);
    expect(await sessionCount()).to.equal(0);
  });

  it('SSO turned off between start and callback gives unavailable', async () => {
    const started = await svc.start({ orgSlug: slugA });
    const url = new URL(started.redirectUrl);
    entra.nextIdToken = await entra.issue({ ...person(), nonce: url.searchParams.get('nonce') });
    await db.ssoConfig.update({ where: { organizationId: orgA }, data: { enabled: false } });
    const r = await svc.finish({
      state: url.searchParams.get('state')!,
      code: CODE,
      bindingCookie: started.bindingCookie.value,
    });
    expect(r).to.deep.equal({ kind: 'denied', reason: 'unavailable' });
    expect(await userCount()).to.equal(0);
  });

  describe('test mode', () => {
    async function adminSession() {
      const admin = await db.user.create({
        data: { email: `admin-${randomUUID()}@x.io`, name: 'Admin' },
      });
      await db.membership.create({
        data: { userId: admin.id, organizationId: orgA, role: 'org_admin' },
      });
      const s = await sessions.create(admin.id, orgA, { method: 'password' });
      const row = await db.userSession.findUnique({ where: { tokenHash: sha256Hex(s.token) } });
      return { adminId: admin.id, sessionId: row.id as string };
    }

    async function testSignIn(sessionId: string, claims: Record<string, unknown>) {
      const started = await svc.startTest({ orgId: orgA, sessionId });
      const url = new URL(started.redirectUrl);
      entra.nextIdToken = await entra.issue({ nonce: url.searchParams.get('nonce'), ...claims });
      return svc.finish({
        state: url.searchParams.get('state')!,
        code: entra.authorize(started.redirectUrl),
        bindingCookie: started.bindingCookie.value,
      });
    }

    it('test mode creates no session and returns the role and claim names only', async () => {
      // Allowed before SSO is enabled or tested.
      await db.ssoConfig.update({
        where: { organizationId: orgA },
        data: { enabled: false, testedAt: null },
      });
      const { sessionId } = await adminSession();
      const users = await userCount();
      const sessionsBefore = await sessionCount();
      const p = person({ roles: ['Xenon.Engineer', 'Xenon.Viewer'] });
      const r = await testSignIn(sessionId, p);
      expect(r.kind).to.equal('test');
      if (r.kind !== 'test') return;
      expect(r.role).to.equal('engineer');
      expect(r.email).to.equal('ok');
      expect(r.claimNames).to.include.members(['oid', 'tid', 'email', 'roles', 'nonce', 'iss']);
      const serialised = JSON.stringify(r);
      for (const value of [p.oid, p.email, entra.tenantId, 'Xenon.Engineer', p.name]) {
        expect(serialised).to.not.include(value);
      }
      expect(await userCount()).to.equal(users);
      expect(await sessionCount()).to.equal(sessionsBefore);
      expect(await db.userIdentity.count()).to.equal(0);
      expect(
        (await db.ssoConfig.findUnique({ where: { organizationId: orgA } })).testedAt,
      ).to.not.equal(null);
    });

    const testedAt = async () =>
      (await db.ssoConfig.findUnique({ where: { organizationId: orgA } })).testedAt;

    it('a test whose token carries no address does not count as tested, and says why', async () => {
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { testedAt: null } });
      const { sessionId } = await adminSession();
      // A mapped role, but neither an email nor a user name that looks like one.
      const r = await testSignIn(sessionId, {
        ...person(),
        email: undefined,
        preferred_username: 'no-at-sign',
      });
      expect(r).to.deep.include({ kind: 'test', role: 'engineer', email: 'missing' });
      expect(await testedAt()).to.equal(null);
    });

    it('a test whose address a local account already holds does not count as tested', async () => {
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { testedAt: null } });
      const { sessionId } = await adminSession();
      const p = person();
      await db.user.create({ data: { email: p.email.toLowerCase(), name: 'Local' } });
      const r = await testSignIn(sessionId, p);
      expect(r).to.deep.include({ kind: 'test', role: 'engineer', email: 'taken' });
      expect(await testedAt()).to.equal(null);
    });

    it('a person already signing in with this identity passes the test whatever their address', async () => {
      const p = person();
      await signIn(p);
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { testedAt: null } });
      const { sessionId } = await adminSession();
      const r = await testSignIn(sessionId, { ...p, email: undefined });
      expect(r).to.deep.include({ kind: 'test', role: 'engineer', email: 'ok' });
      expect(await testedAt()).to.not.equal(null);
    });

    it('a test sign-in with no mapped role says so and does not count as tested', async () => {
      await db.ssoConfig.update({ where: { organizationId: orgA }, data: { testedAt: null } });
      const { sessionId } = await adminSession();
      const r = await testSignIn(sessionId, person({ roles: ['Unknown.Role'] }));
      expect(r).to.deep.include({ kind: 'test', role: null });
      expect(
        (await db.ssoConfig.findUnique({ where: { organizationId: orgA } })).testedAt,
      ).to.equal(null);
    });

    it("test mode needs the admin's live session in that organisation", async () => {
      const { sessionId } = await adminSession();
      const started = await svc.startTest({ orgId: orgA, sessionId });
      const url = new URL(started.redirectUrl);
      entra.nextIdToken = await entra.issue({ ...person(), nonce: url.searchParams.get('nonce') });
      await sessions.revoke(sessionId);
      const r = await svc.finish({
        state: url.searchParams.get('state')!,
        code: CODE,
        bindingCookie: started.bindingCookie.value,
      });
      expect(r).to.deep.equal({ kind: 'denied', reason: 'bad_state' });
      // A live session of organisation A cannot start a test of organisation B.
      await configure(orgB, { tenantId: OTHER_TENANT, clientSecretEnc: secrets.seal('s', orgB) });
      let err: unknown = null;
      try {
        await svc.startTest({ orgId: orgB, sessionId: (await adminSession()).sessionId });
      } catch (e) {
        err = e;
      }
      expect(err).to.be.instanceOf(SsoDenied);
    });
  });

  it('audit has auth.sso.login and auth.sso.denied with a reason and no token', async () => {
    const ok = await signIn(person({ roles: ['Xenon.Viewer'] }));
    const bad = await signIn(person({ roles: [] }));
    const login = audit.filter((e) => e.action === 'auth.sso.login');
    expect(login).to.have.length(1);
    const user = await db.user.findFirst();
    expect(login[0]).to.deep.include({ orgId: orgA, outcome: 'success' });
    expect(login[0].actor).to.deep.equal({ type: 'user', id: user.id });
    expect(login[0].detail).to.deep.include({ role: 'viewer', created: true });
    const denied = audit.filter((e) => e.action === 'auth.sso.denied');
    expect(denied).to.have.length(1);
    expect(denied[0]).to.deep.include({ orgId: orgA, outcome: 'failure' });
    expect(denied[0].detail).to.deep.equal({ reason: 'no_role' });
    const all = JSON.stringify(audit);
    for (const secret of [
      ok.code,
      CLIENT_SECRET,
      ok.state,
      ok.binding,
      ok.idToken!,
      bad.idToken!,
      (ok.result as any).token,
      (ok.result as any).csrfToken,
    ]) {
      expect(all).to.not.include(secret);
    }
  });
});
