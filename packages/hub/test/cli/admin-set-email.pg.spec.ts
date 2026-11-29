/**
 * `xenon-hub admin set-email`: the remedy for an SSO sign-in denied `email_taken` (a local account
 * already holds the address Entra names). Real Postgres.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { parseSetEmailArgs, runAdmin } from '../../src/cli/admin';
import { UserService } from '../../src/auth/UserService';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe('admin set-email arguments', () => {
  it('needs --email and --new-email, and accepts --opt=value', () => {
    expect(
      parseSetEmailArgs(['set-email', '--email', 'a@x.io', '--new-email=b@x.io']),
    ).to.deep.equal({ command: 'set-email', email: 'a@x.io', newEmail: 'b@x.io' });
    for (const argv of [
      ['set-email'],
      ['set-email', '--email', 'a@x.io'],
      ['set-email', '--new-email', 'b@x.io'],
      ['set-email', '--email', 'a@x.io', '--new-email'],
      ['set-email', '--email', 'a@x.io', '--new-email', 'b@x.io', '--org', 'o'],
    ]) {
      expect(() => parseSetEmailArgs(argv), argv.join(' ')).to.throw(/--|Unknown option/);
    }
  });
});

(TEST_DATABASE_URL ? describe : describe.skip)('admin set-email (real Postgres)', function () {
  this.timeout(60_000);
  let testDb: TestDb;
  let db: any;
  let users: UserService;
  let audit: any[];
  const cli = () => ({ audit: { record: async (e: any) => void audit.push(e) } });

  async function local(email: string, orgs: string[] = ['org_default']) {
    const u = await users.createUser({ email, password: 'correct horse battery staple' });
    for (const orgId of orgs) await users.addMembership(u.id, orgId, 'engineer');
    return u;
  }

  before(async () => {
    testDb = createTestDb('admin_set_email');
    db = testDb.db;
    users = new UserService(db);
    await db.organization.create({ data: { id: 'org_x', name: 'X', slug: 'org-x' } });
  });
  beforeEach(() => {
    audit = [];
  });
  after(async () => {
    if (testDb) await testDb.drop();
  });

  it('changes a local account address, case-folded, prints a confirmation and audits it', async () => {
    const u = await local(`Pat.${randomUUID().slice(0, 6)}@Contoso.com`, ['org_default', 'org_x']);
    const next = `pat.local.${randomUUID().slice(0, 6)}@contoso.com`;
    const out = await runAdmin(
      ['set-email', '--email', u.email.toUpperCase(), '--new-email', `  ${next.toUpperCase()} `],
      db,
      cli(),
    );
    expect(out).to.equal(`Changed the email of user ${u.id} to ${next}`);
    expect((await db.user.findUnique({ where: { id: u.id } })).email).to.equal(next);
    // The old address is free for the Entra sign-in that was denied email_taken.
    expect(await users.findByEmail(u.email)).to.equal(null);
    const events = audit.filter((e) => e.action === 'user.email_change');
    expect(events.map((e) => e.orgId).sort()).to.deep.equal(['org_default', 'org_x']);
    for (const e of events) {
      expect(e.target).to.deep.equal({ type: 'user', id: u.id });
      expect(e.outcome ?? 'success').to.equal('success');
    }
  });

  it('drops unused reset and invite tokens (emailed to the old address) and keeps used ones', async () => {
    const u = await local(`tok.${randomUUID().slice(0, 6)}@x.io`);
    const token = (purpose: string, usedAt: Date | null) =>
      db.userToken.create({
        data: {
          userId: u.id,
          purpose,
          tokenHash: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000),
          usedAt,
        },
      });
    const reset = await token('password_reset', null);
    const invite = await token('invite', null);
    const used = await token('password_reset', new Date());
    await runAdmin(
      ['set-email', '--email', u.email, '--new-email', `moved.${randomUUID().slice(0, 6)}@x.io`],
      db,
      cli(),
    );
    expect(await db.userToken.findUnique({ where: { id: reset.id } })).to.equal(null);
    expect(await db.userToken.findUnique({ where: { id: invite.id } })).to.equal(null);
    expect(await db.userToken.findUnique({ where: { id: used.id } })).to.not.equal(null);
  });

  it('a refused change leaves the tokens alone', async () => {
    const a = await local(`keep.a.${randomUUID().slice(0, 6)}@x.io`);
    const b = await local(`keep.b.${randomUUID().slice(0, 6)}@x.io`);
    const t = await db.userToken.create({
      data: {
        userId: a.id,
        purpose: 'password_reset',
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    await failure(runAdmin(['set-email', '--email', a.email, '--new-email', b.email], db, cli()));
    expect(await db.userToken.findUnique({ where: { id: t.id } })).to.not.equal(null);
  });

  it('refuses an address another account holds, and changes nothing', async () => {
    const a = await local(`a.${randomUUID().slice(0, 6)}@x.io`);
    const b = await local(`b.${randomUUID().slice(0, 6)}@x.io`);
    const err = await failure(
      runAdmin(['set-email', '--email', a.email, '--new-email', b.email.toUpperCase()], db, cli()),
    );
    expect(err?.message).to.match(/already/);
    expect((await db.user.findUnique({ where: { id: a.id } })).email).to.equal(a.email);
  });

  it('refuses a user Entra manages (an identity row), an unknown user and a bad address', async () => {
    const managed = await users.createUser({ email: `sso.${randomUUID().slice(0, 6)}@x.io` });
    await db.userIdentity.create({
      data: {
        userId: managed.id,
        organizationId: 'org_default',
        tenantId: randomUUID(),
        oid: randomUUID(),
      },
    });
    const managedErr = await failure(
      runAdmin(['set-email', '--email', managed.email, '--new-email', 'new@x.io'], db, cli()),
    );
    expect(managedErr?.message).to.match(/Entra/);
    expect((await db.user.findUnique({ where: { id: managed.id } })).email).to.equal(managed.email);
    expect(
      (
        await failure(
          runAdmin(['set-email', '--email', 'nobody@x.io', '--new-email', 'n@x.io'], db),
        )
      )?.message,
    ).to.match(/No user/);
    const u = await local(`c.${randomUUID().slice(0, 6)}@x.io`);
    for (const bad of ['not-an-address', 'a b@x.io', `${'x'.repeat(320)}@x.io`]) {
      expect(
        (await failure(runAdmin(['set-email', '--email', u.email, '--new-email', bad], db)))
          ?.message,
        bad,
      ).to.match(/valid email/);
    }
    expect(audit.filter((e) => e.action === 'user.email_change')).to.deep.equal([]);
  });
});
