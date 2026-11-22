/** Users, memberships and service accounts against a real Postgres. */
import { expect } from 'chai';
import { UserService } from '../../src/auth/UserService';
import { UserSessionService } from '../../src/auth/UserSessionService';
import { verifyPassword } from '../../src/auth/passwords';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

(TEST_DATABASE_URL ? describe : describe.skip)('UserService (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let revoked: string[];
  let reasons: string[];
  let opts: any[];
  let failRevoke = false;
  let svc: UserService;

  async function failure(p: Promise<unknown>): Promise<Error | undefined> {
    try {
      await p;
    } catch (e) {
      return e as Error;
    }
    return undefined;
  }

  before(async () => {
    testDb = createTestDb('users_test');
    db = testDb.db;
    await db.organization.create({ data: { id: 'org_a', name: 'A', slug: 'a' } });
    await db.organization.create({ data: { id: 'org_b', name: 'B', slug: 'b' } });
    revoked = [];
    reasons = [];
    opts = [];
    svc = new UserService(db, {
      onRevoke: async (id, reason, o) => {
        if (failRevoke) throw new Error('simulated: sockets would not close');
        revoked.push(id);
        reasons.push(reason);
        opts.push(o);
      },
    });
  });
  after(async () => {
    if (testDb) await testDb.drop();
  });
  beforeEach(() => {
    revoked.length = 0;
    reasons.length = 0;
    opts.length = 0;
    failRevoke = false;
  });

  it('folds email case and whitespace on create and lookup, and rejects a duplicate', async () => {
    const bob = await svc.createUser({ email: ' Bob@Example.com' });
    expect(bob.email).to.equal('bob@example.com');
    expect((await svc.findByEmail('bob@example.com'))?.id).to.equal(bob.id);
    expect((await svc.findByEmail('  BOB@EXAMPLE.COM '))?.id).to.equal(bob.id);
    const err = await failure(svc.createUser({ email: 'BOB@example.com' }));
    expect(err?.message).to.match(/already exists/i);
    expect(await svc.findByEmail('nobody@example.com')).to.equal(null);
  });

  it('stores a verifiable hash, never the password, and enforces the policy', async () => {
    const u = await svc.createUser({ email: 'pw@example.com', password: 'x7Kp!q2vNb9z' });
    const row = await db.user.findUnique({ where: { id: u.id } });
    expect(row.passwordHash).to.match(/^scrypt\$/);
    expect(await verifyPassword('x7Kp!q2vNb9z', row.passwordHash)).to.equal(true);
    const err = await failure(svc.createUser({ email: 'weak@example.com', password: 'short' }));
    expect(err?.message).to.match(/at least 12/);
    expect(await svc.findByEmail('weak@example.com')).to.equal(null);
  });

  it('createUser without a password leaves it unset', async () => {
    const u = await svc.createUser({ email: 'invited@example.com' });
    expect((await db.user.findUnique({ where: { id: u.id } })).passwordHash).to.equal(null);
  });

  it('setPassword replaces the hash, stamps passwordChangedAt and revokes', async () => {
    const u = await svc.createUser({ email: 'sp@example.com' });
    await svc.setPassword(u.id, 'correct horse battery');
    const row = await db.user.findUnique({ where: { id: u.id } });
    expect(await verifyPassword('correct horse battery', row.passwordHash)).to.equal(true);
    expect(row.passwordChangedAt).to.be.instanceOf(Date);
    expect(revoked).to.deep.equal([u.id]);
    expect(reasons).to.deep.equal(['password']);
    const err = await failure(svc.setPassword(u.id, 'password1234'));
    expect(err?.message).to.match(/common/);
    expect(revoked).to.deep.equal([u.id]);
  });

  it('memberships: add, change role, remove; rejects platform_admin and unknown roles', async () => {
    const u = await svc.createUser({ email: 'm@example.com' });
    await svc.addMembership(u.id, 'org_a', 'viewer');
    expect((await failure(svc.addMembership(u.id, 'org_a', 'viewer')))?.message).to.match(
      /already/i,
    );
    for (const bad of ['platform_admin', 'root']) {
      const err = await failure(svc.addMembership(u.id, 'org_b', bad as any));
      expect(err?.message, bad).to.match(/role/i);
    }
    expect(await db.membership.count({ where: { userId: u.id } })).to.equal(1);

    revoked.length = 0;
    await svc.changeRole('org_a', u.id, 'engineer');
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId: u.id, organizationId: 'org_a' } },
    });
    expect(m.role).to.equal('engineer');
    expect(
      (await failure(svc.changeRole('org_a', u.id, 'platform_admin' as any)))?.message,
    ).to.match(/role/i);
    expect((await failure(svc.changeRole('org_b', u.id, 'viewer')))?.message).to.match(
      /not a member/i,
    );
    expect(revoked).to.deep.equal([u.id]);

    await svc.removeMembership('org_a', u.id);
    expect(await db.membership.count({ where: { userId: u.id } })).to.equal(0);
    expect(revoked).to.deep.equal([u.id, u.id]);
    expect(reasons).to.deep.equal(['role', 'membership']);
  });

  it('setPassword passes the session to keep, and a failing revocation hook does not fail the change', async () => {
    const u = await svc.createUser({ email: 'keep@example.com' });
    await svc.setPassword(u.id, 'correct horse battery', { exceptSessionId: 's1' });
    expect(opts).to.deep.equal([{ exceptSessionId: 's1' }]);

    failRevoke = true;
    await svc.setPassword(u.id, 'another long passphrase');
    await svc.setStatus(u.id, 'disabled');
    expect((await db.user.findUnique({ where: { id: u.id } })).status).to.equal('disabled');
  });

  it('a password change refuses older sessions even when revoking them failed (keeps the changing one)', async () => {
    const u = await svc.createUser({
      email: 'stamp@example.com',
      password: 'first long passphrase',
    });
    await svc.addMembership(u.id, 'org_a', 'engineer');
    const sessions = new UserSessionService(db);
    const changing = await sessions.create(u.id, 'org_a', {});
    const other = await sessions.create(u.id, 'org_a', {});
    const changingId = (await sessions.verify(changing.token))!.sessionId!;
    expect(await sessions.verify(other.token)).to.not.equal(null);

    failRevoke = true; // the hook that would revoke the other session fails
    await svc.setPassword(u.id, 'second long passphrase', { exceptSessionId: changingId });

    expect(await sessions.verify(other.token), 'other session').to.equal(null);
    expect((await sessions.verify(changing.token))?.sessionId, 'changing session').to.equal(
      changingId,
    );
    // A session signed in after the change is fine.
    const later = await sessions.create(u.id, 'org_a', {});
    expect(await sessions.verify(later.token)).to.not.equal(null);

    // A reset (no session kept) refuses every earlier session, the changing one included.
    await svc.setPassword(u.id, 'third long passphrase');
    expect(await sessions.verify(changing.token)).to.equal(null);
    expect(await sessions.verify(later.token)).to.equal(null);
  });

  it('setStatus disables and re-enables, revokes, and rejects other values', async () => {
    const u = await svc.createUser({ email: 'st@example.com' });
    await svc.setStatus(u.id, 'disabled');
    expect((await db.user.findUnique({ where: { id: u.id } })).status).to.equal('disabled');
    expect(revoked).to.deep.equal([u.id]);
    expect(reasons).to.deep.equal(['status']);
    await svc.setStatus(u.id, 'active');
    expect((await db.user.findUnique({ where: { id: u.id } })).status).to.equal('active');
    expect((await failure(svc.setStatus(u.id, 'banned' as any)))?.message).to.match(/status/i);
  });

  it('createServiceAccount stores org, name, role and creator; rejects platform_admin', async () => {
    const u = await svc.createUser({ email: 'sa@example.com' });
    const sa = await svc.createServiceAccount('org_a', 'ci', 'engineer', u.id);
    expect(sa).to.include({
      organizationId: 'org_a',
      name: 'ci',
      role: 'engineer',
      createdBy: u.id,
    });
    const err = await failure(
      svc.createServiceAccount('org_a', 'x', 'platform_admin' as any, u.id),
    );
    expect(err?.message).to.match(/role/i);
  });

  it('hasUsableAdminUser needs active + password + (org_admin membership or platformAdmin)', async () => {
    const fresh = new UserService(db);
    // Earlier tests created users with no admin rights.
    expect(await fresh.hasUsableAdminUser()).to.equal(false);
    const a = await fresh.createUser({ email: 'adm1@example.com' });
    await fresh.addMembership(a.id, 'org_b', 'org_admin');
    // A second, passwordless org admin: lets `a` be disabled and demoted (the last-admin guard)
    // while still not counting as a usable admin.
    const spare = await fresh.createUser({ email: 'adm-spare@example.com' });
    await fresh.addMembership(spare.id, 'org_b', 'org_admin');
    expect(await fresh.hasUsableAdminUser()).to.equal(false); // no password
    await fresh.setPassword(a.id, 'correct horse battery');
    await fresh.setStatus(a.id, 'disabled');
    expect(await fresh.hasUsableAdminUser()).to.equal(false); // disabled
    await fresh.setStatus(a.id, 'active');
    expect(await fresh.hasUsableAdminUser()).to.equal(true);
    await fresh.changeRole('org_b', a.id, 'engineer');
    expect(await fresh.hasUsableAdminUser()).to.equal(false); // engineer is not enough
    await db.user.update({ where: { id: a.id }, data: { platformAdmin: true } });
    expect(await fresh.hasUsableAdminUser()).to.equal(true);
  });
});
