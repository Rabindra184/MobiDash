/**
 * Two-step sign-in (ADR-0052) on the real Hub against a real Postgres: enrollment in a session and
 * at sign-in, the second step and its limits, recovery codes, the organisation's rule, the admin
 * and CLI resets, and every way into a session (password, invitation, organisation switch).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { totpAt } from '../../src/auth/totp';
import type { UserService } from '../../src/auth/UserService';
import type { UserTokenService } from '../../src/auth/UserTokenService';
import { runAdmin } from '../../src/cli/admin';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const V1 = '/xenon/api/v1';
const PASSWORD = 'two step sign-in test password';
const SECRET_KEY = 'm'.repeat(40);

type Role = 'org_admin' | 'engineer' | 'viewer';

(TEST_DATABASE_URL ? describe : describe.skip)('two-step sign-in (real Postgres)', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let users: UserService;
  let tokens: UserTokenService;
  let keys: ApiKeyService;
  let savedKey: string | undefined;
  let mfaLimiter: LoginRateLimiter;
  let n = 0;

  async function boot(): Promise<http.Server> {
    mfaLimiter = new LoginRateLimiter();
    const s = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: null,
      apiKey: 'mfa-bootstrap',
      allowedOrigins: [],
      devMode: false,
      publicUrl: 'http://localhost:4723',
      loginLimiter: new LoginRateLimiter({ emailLimit: 1000 }),
      mfaLimiter,
    });
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return s;
  }

  before(async () => {
    savedKey = process.env.XENON_SECRETS_KEY;
    process.env.XENON_SECRETS_KEY = SECRET_KEY;
    testDb = createTestDb('mfa');
    db = testDb.db;
    server = await boot();
    users = (server as any).userService;
    tokens = (server as any).userTokens;
    keys = new ApiKeyService(db);
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (savedKey === undefined) delete process.env.XENON_SECRETS_KEY;
    else process.env.XENON_SECRETS_KEY = savedKey;
    await testDb.drop();
  });

  async function org(): Promise<string> {
    const id = `o_${++n}_${randomUUID().slice(0, 6)}`;
    await db.organization.create({
      data: { id, name: `O ${id}`, slug: `s-${id}`.replace(/_/g, '-') },
    });
    return id;
  }
  async function person(orgId: string, role: Role = 'engineer') {
    const email = `p${++n}-${randomUUID().slice(0, 6)}@example.com`;
    const user = await users.createUser({ email, name: `P${n}`, password: PASSWORD });
    await users.addMembership(user.id, orgId, role);
    return { id: user.id as string, email };
  }
  async function adminKey(orgId: string): Promise<string> {
    const admin = await person(orgId, 'org_admin');
    return (
      await keys.create({ orgId, owner: { type: 'user', id: admin.id }, name: 'k', scopes: 'all' })
    ).key;
  }
  const login = (email: string, password = PASSWORD) =>
    request(server).post(`${V1}/auth/login`).send({ email, password });
  const cookieOf = (res: request.Response) =>
    ((res.headers['set-cookie'] as unknown as string[])[0] as string).split(';')[0];
  const browser = (res: request.Response) => ({
    Cookie: cookieOf(res),
    'X-Xenon-CSRF': res.body.csrfToken as string,
  });
  const second = (challenge: string, body: Record<string, string>) =>
    request(server)
      .post(`${V1}/auth/login/mfa`)
      .send({ challenge, ...body });

  /** Enrolls `email` in a session of their own; returns the secret and recovery codes. */
  async function enroll(email: string) {
    const first = await login(email).expect(200);
    const h = browser(first);
    const offer = await request(server)
      .post(`${V1}/auth/mfa/enroll`)
      .set(h)
      .send({ password: PASSWORD })
      .expect(200);
    const done = await request(server)
      .post(`${V1}/auth/mfa/confirm`)
      .set(h)
      .send({ code: totpAt(offer.body.secret, Date.now()) })
      .expect(200);
    return { secret: offer.body.secret as string, codes: done.body.recoveryCodes as string[], h };
  }
  /** A code for a step the factor has not used yet: tests forget the last used step. */
  async function freshCode(userId: string, secret: string): Promise<string> {
    await db.userMfa.update({ where: { userId }, data: { lastUsedStep: null } });
    return totpAt(secret, Date.now());
  }

  it('signs in with a password alone when nobody asks for a second factor', async () => {
    const o = await org();
    const p = await person(o);
    const res = await login(p.email).expect(200);
    expect(res.body.mfa).to.equal(undefined);
    expect(res.body.csrfToken).to.be.a('string');
  });

  it('enrolls in a session: secret shown, confirmed by a code, ten recovery codes once', async () => {
    const o = await org();
    const p = await person(o);
    const first = await login(p.email).expect(200);
    const h = browser(first);
    // A session cookie alone cannot install an authenticator: the password is asked for.
    await request(server).post(`${V1}/auth/mfa/enroll`).set(h).expect(400);
    await request(server)
      .post(`${V1}/auth/mfa/enroll`)
      .set(h)
      .send({ password: 'not the password at all' })
      .expect(403);
    expect(await db.userMfa.count({ where: { userId: p.id } })).to.equal(0);
    const offer = await request(server)
      .post(`${V1}/auth/mfa/enroll`)
      .set(h)
      .send({ password: PASSWORD })
      .expect(200);
    expect(offer.body.secret).to.match(/^[A-Z2-7]{32}$/);
    expect(offer.body.otpauthUrl).to.match(/^otpauth:\/\/totp\//);
    expect(offer.headers['cache-control']).to.equal('no-store');
    // Not on until confirmed: a sign-in still needs only the password.
    expect((await login(p.email).expect(200)).body.mfa).to.equal(undefined);
    await request(server)
      .post(`${V1}/auth/mfa/confirm`)
      .set(h)
      .send({ code: '000000' })
      .expect(403);
    const done = await request(server)
      .post(`${V1}/auth/mfa/confirm`)
      .set(h)
      .send({ code: totpAt(offer.body.secret, Date.now()) })
      .expect(200);
    expect(done.body.recoveryCodes).to.have.length(10);
    const status = await request(server).get(`${V1}/auth/mfa`).set(h).expect(200);
    expect(status.body).to.include({ enabled: true, recoveryCodesLeft: 10, required: false });
    // The secret is sealed at rest, never stored as typed.
    const row = await db.userMfa.findUnique({ where: { userId: p.id } });
    expect(row.secretEnc).to.not.include(offer.body.secret);
    // The enrolling session counts as verified.
    const s = await db.userSession.findFirst({
      where: { userId: p.id, revokedAt: null, mfaVerifiedAt: { not: null } },
    });
    expect(s).to.not.equal(null);
    // Audited without the secret or a code.
    const ev = await db.auditEvent.findFirst({
      where: { action: 'auth.mfa.enroll', targetId: p.id },
    });
    expect(ev).to.not.equal(null);
    expect(JSON.stringify(ev, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).to.not.include(
      offer.body.secret,
    );
  });

  it('asks for the second step after a right password, with no session until it passes', async () => {
    const o = await org();
    const p = await person(o);
    const { secret } = await enroll(p.email);
    const first = await login(p.email).expect(200);
    expect(first.headers['set-cookie']).to.equal(undefined);
    expect(first.body.mfa.kind).to.equal('verify');
    expect(first.body.csrfToken).to.equal(undefined);
    // A wrong password never reaches the second step.
    expect((await login(p.email, 'wrong password!!').expect(401)).body.mfa).to.equal(undefined);
    await second(first.body.mfa.challenge, { code: '123456' }).expect(401);
    const ok = await second(first.body.mfa.challenge, {
      code: await freshCode(p.id, secret),
    }).expect(200);
    expect(ok.body.csrfToken).to.be.a('string');
    const me = await request(server).get(`${V1}/me`).set('Cookie', cookieOf(ok)).expect(200);
    expect(me.body.actor.id).to.equal(p.id);
    // Single use: the challenge is spent.
    await second(first.body.mfa.challenge, { code: totpAt(secret, Date.now()) }).expect(401);
  });

  it('accepts each code once (a replayed code fails on a new challenge)', async () => {
    const o = await org();
    const p = await person(o);
    const { secret } = await enroll(p.email);
    const code = await freshCode(p.id, secret);
    const a = await login(p.email).expect(200);
    await second(a.body.mfa.challenge, { code }).expect(200);
    const b = await login(p.email).expect(200);
    await second(b.body.mfa.challenge, { code }).expect(401);
  });

  it('spends a recovery code once, whatever its case or dashes', async () => {
    const o = await org();
    const p = await person(o);
    const { codes, h } = await enroll(p.email);
    const a = await login(p.email).expect(200);
    await second(a.body.mfa.challenge, { recoveryCode: codes[0].toLowerCase() }).expect(200);
    const b = await login(p.email).expect(200);
    await second(b.body.mfa.challenge, { recoveryCode: codes[0] }).expect(401);
    const status = await request(server).get(`${V1}/auth/mfa`).set(h).expect(200);
    expect(status.body.recoveryCodesLeft).to.equal(9);
  });

  it('kills a challenge after five wrong codes, even for a right sixth', async () => {
    const o = await org();
    const p = await person(o);
    const { secret } = await enroll(p.email);
    const a = await login(p.email).expect(200);
    for (let i = 0; i < 5; i++) {
      await second(a.body.mfa.challenge, { code: '000001' }).expect(401);
    }
    // Forget the per-person count, so only the challenge's own cap is left to refuse.
    (mfaLimiter as any).entries.clear();
    const last = await second(a.body.mfa.challenge, { code: await freshCode(p.id, secret) });
    expect(last.status).to.equal(401);
    expect(last.body.error).to.equal('mfa_challenge_expired');
    expect(last.headers['set-cookie']).to.equal(undefined);
  });

  it("limits wrong codes per user across challenges (the password's success does not reset it)", async () => {
    const o = await org();
    const p = await person(o);
    await enroll(p.email);
    let limited = false;
    for (let i = 0; i < 8 && !limited; i++) {
      const a = await login(p.email).expect(200);
      const res = await second(a.body.mfa.challenge, { code: '999999' });
      if (res.status === 429) limited = true;
      else expect(res.status).to.equal(401);
    }
    expect(limited).to.equal(true);
  });

  it('refuses the second step when the password changed after the first', async () => {
    const o = await org();
    const p = await person(o);
    const { secret } = await enroll(p.email);
    const a = await login(p.email).expect(200);
    await new Promise((r) => setTimeout(r, 5));
    await users.setPassword(p.id, 'a brand new password here');
    const res = await second(a.body.mfa.challenge, { code: await freshCode(p.id, secret) });
    expect(res.status).to.equal(401);
    expect(res.headers['set-cookie']).to.equal(undefined);
  });

  it("an organisation's rule makes a person without a factor enroll at sign-in", async () => {
    const o = await org();
    const key = await adminKey(o);
    const p = await person(o);
    await request(server)
      .put(`${V1}/security/settings`)
      .set('X-Xenon-API-Key', key)
      .send({ mfaRequired: true })
      .expect(200);
    const a = await login(p.email).expect(200);
    expect(a.body.mfa.kind).to.equal('enroll');
    expect(a.headers['set-cookie']).to.equal(undefined);
    const offer = await request(server)
      .post(`${V1}/auth/login/mfa/enroll`)
      .send({ challenge: a.body.mfa.challenge })
      .expect(200);
    // The same secret on a second ask.
    const again = await request(server)
      .post(`${V1}/auth/login/mfa/enroll`)
      .send({ challenge: a.body.mfa.challenge })
      .expect(200);
    expect(again.body.secret).to.equal(offer.body.secret);
    // A recovery code means nothing before a factor exists.
    await second(a.body.mfa.challenge, { recoveryCode: 'AAAA-AAAA-AAAA-AAAA' }).expect(401);
    const ok = await second(a.body.mfa.challenge, {
      code: totpAt(offer.body.secret, Date.now()),
    }).expect(200);
    expect(ok.body.recoveryCodes).to.have.length(10);
    const status = await request(server).get(`${V1}/auth/mfa`).set(browser(ok)).expect(200);
    expect(status.body).to.include({ enabled: true, required: true });
    // Turning it off is refused while required.
    const off = await request(server)
      .post(`${V1}/auth/mfa/disable`)
      .set(browser(ok))
      .send({ password: PASSWORD, recoveryCode: ok.body.recoveryCodes[0] })
      .expect(409);
    expect(off.body.error).to.equal('mfa_required');
  });

  it('a verify challenge has no enrollment to offer', async () => {
    const o = await org();
    const p = await person(o);
    await enroll(p.email);
    const a = await login(p.email).expect(200);
    await request(server)
      .post(`${V1}/auth/login/mfa/enroll`)
      .send({ challenge: a.body.mfa.challenge })
      .expect(401);
  });

  it('turning the rule on ends password sessions that passed no second factor', async () => {
    const o = await org();
    const key = await adminKey(o);
    const plain = await person(o);
    const verified = await person(o);
    const plainSession = browser(await login(plain.email).expect(200));
    const { h: verifiedSession } = await enroll(verified.email);
    await request(server).get(`${V1}/me`).set(plainSession).expect(200);
    const res = await request(server)
      .put(`${V1}/security/settings`)
      .set('X-Xenon-API-Key', key)
      .send({ mfaRequired: true })
      .expect(200);
    expect(res.body.mfaRequired).to.equal(true);
    await request(server).get(`${V1}/me`).set(plainSession).expect(401);
    await request(server).get(`${V1}/me`).set(verifiedSession).expect(200);
    const ev = await db.auditEvent.findFirst({
      where: { action: 'security.update', organizationId: o },
    });
    expect(ev).to.not.equal(null);
  });

  it("an admin's own unverified browser session cannot turn the rule on", async () => {
    const o = await org();
    const admin = await person(o, 'org_admin');
    const h = browser(await login(admin.email).expect(200));
    const res = await request(server)
      .put(`${V1}/security/settings`)
      .set(h)
      .send({ mfaRequired: true })
      .expect(409);
    expect(res.body.error).to.equal('enroll_first');
    const { h: verified } = await enroll(admin.email);
    await request(server)
      .put(`${V1}/security/settings`)
      .set(verified)
      .send({ mfaRequired: true })
      .expect(200);
    // Engineers may not read or change it.
    const eng = await person(o);
    const engKey = (
      await keys.create({ orgId: o, owner: { type: 'user', id: eng.id }, name: 'k', scopes: 'all' })
    ).key;
    await request(server).get(`${V1}/security/settings`).set('X-Xenon-API-Key', engKey).expect(403);
  });

  it('a password session cannot switch into an organisation that requires a second factor', async () => {
    const a = await org();
    const b = await org();
    const key = await adminKey(b);
    const p = await person(a);
    await users.addMembership(p.id, b, 'viewer');
    // Signed in before B's rule existed, into A (first by name order is not guaranteed: pick A).
    const res = await login(p.email).expect(200);
    const h = browser(res);
    await request(server).post(`${V1}/session/organization`).set(h).send({ orgId: a }).expect(200);
    await request(server)
      .put(`${V1}/security/settings`)
      .set('X-Xenon-API-Key', key)
      .send({ mfaRequired: true })
      .expect(200);
    await request(server).post(`${V1}/session/organization`).set(h).send({ orgId: b }).expect(404);
    // And a new sign-in, which may land in B, has to enroll.
    expect((await login(p.email).expect(200)).body.mfa.kind).to.equal('enroll');
  });

  it('an SSO sign-in carries no second factor into another organisation that requires one', async () => {
    const a = await org();
    const b = await org();
    const key = await adminKey(b);
    const p = await person(a);
    await users.addMembership(p.id, b, 'viewer');
    // As an Entra sign-in into A would leave it: an identity in A, a session recorded as SSO.
    await db.userIdentity.create({
      data: { userId: p.id, organizationId: a, tenantId: randomUUID(), oid: randomUUID() },
    });
    const res = await login(p.email).expect(200);
    const h = browser(res);
    await request(server).post(`${V1}/session/organization`).set(h).send({ orgId: a }).expect(200);
    await db.userSession.updateMany({ where: { userId: p.id }, data: { method: 'sso' } });
    await request(server)
      .put(`${V1}/security/settings`)
      .set('X-Xenon-API-Key', key)
      .send({ mfaRequired: true })
      .expect(200);
    // A's IdP vouched for nothing in B.
    await request(server).post(`${V1}/session/organization`).set(h).send({ orgId: b }).expect(404);
  });

  it('an API key cannot enroll or turn off a factor', async () => {
    const o = await org();
    const p = await person(o);
    const key = (
      await keys.create({ orgId: o, owner: { type: 'user', id: p.id }, name: 'k', scopes: 'all' })
    ).key;
    await request(server).post(`${V1}/auth/mfa/enroll`).set('X-Xenon-API-Key', key).expect(403);
    await request(server)
      .post(`${V1}/auth/mfa/disable`)
      .set('X-Xenon-API-Key', key)
      .send({ password: PASSWORD, code: '123456' })
      .expect(403);
  });

  it('turns a factor off with the password and a code, and regenerates recovery codes', async () => {
    const o = await org();
    const p = await person(o);
    const { secret, h } = await enroll(p.email);
    const regen = await request(server)
      .post(`${V1}/auth/mfa/recovery-codes`)
      .set(h)
      .send({ code: await freshCode(p.id, secret) })
      .expect(200);
    expect(regen.body.recoveryCodes).to.have.length(10);
    await request(server)
      .post(`${V1}/auth/mfa/disable`)
      .set(h)
      .send({ password: 'not the password', recoveryCode: regen.body.recoveryCodes[0] })
      .expect(403);
    await request(server)
      .post(`${V1}/auth/mfa/disable`)
      .set(h)
      .send({ password: PASSWORD, recoveryCode: regen.body.recoveryCodes[0] })
      .expect(204);
    expect((await login(p.email).expect(200)).body.mfa).to.equal(undefined);
  });

  it('an org admin resets a member whose every membership is theirs; their sign-ins end', async () => {
    const o = await org();
    const key = await adminKey(o);
    const p = await person(o);
    const { h } = await enroll(p.email);
    const res = await request(server)
      .delete(`${V1}/members/${p.id}/mfa`)
      .set('X-Xenon-API-Key', key)
      .expect(200);
    expect(res.body.removed).to.equal(true);
    await request(server).get(`${V1}/me`).set(h).expect(401);
    expect((await login(p.email).expect(200)).body.mfa).to.equal(undefined);
    const ev = await db.auditEvent.findFirst({
      where: { action: 'member.mfa_reset', targetId: p.id },
    });
    expect(ev).to.not.equal(null);

    // Someone with a membership elsewhere: only a platform admin may.
    const other = await org();
    const q = await person(o);
    await users.addMembership(q.id, other, 'viewer');
    await enroll(q.email);
    await request(server)
      .delete(`${V1}/members/${q.id}/mfa`)
      .set('X-Xenon-API-Key', key)
      .expect(403);
    // Another organisation's admin does not see them at all.
    const foreign = await adminKey(await org());
    await request(server)
      .delete(`${V1}/members/${p.id}/mfa`)
      .set('X-Xenon-API-Key', foreign)
      .expect(404);
  });

  it('accepting an invitation is a sign-in: an account with a factor gets the second step', async () => {
    const a = await org();
    const b = await org();
    const p = await person(a);
    const { secret } = await enroll(p.email);
    const invite = await tokens.createInvite(b, p.email, 'viewer', 'test');
    const token = invite.url.split('/').pop();
    const res = await request(server)
      .post(`${V1}/auth/accept-invite`)
      .send({ token, password: PASSWORD })
      .expect(200);
    expect(res.body.mfa.kind).to.equal('verify');
    expect(res.headers['set-cookie']).to.equal(undefined);
    await second(res.body.mfa.challenge, { code: await freshCode(p.id, secret) }).expect(200);
  });

  it('the CLI resets a factor', async () => {
    const o = await org();
    const p = await person(o);
    const { h } = await enroll(p.email);
    const out = await runAdmin(['reset-mfa', '--email', p.email], db);
    expect(out).to.match(/Removed the second factor/);
    await request(server).get(`${V1}/me`).set(h).expect(401);
    expect(await db.userMfa.count({ where: { userId: p.id } })).to.equal(0);
    expect(await runAdmin(['reset-mfa', '--email', p.email], db)).to.match(/has no second factor/);
  });

  it('without XENON_SECRETS_KEY nobody enrolls and no organisation can require it', async () => {
    delete process.env.XENON_SECRETS_KEY;
    const bare = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: null,
      apiKey: 'mfa-bootstrap',
      allowedOrigins: [],
      devMode: false,
      loginLimiter: new LoginRateLimiter({ emailLimit: 1000 }),
    });
    process.env.XENON_SECRETS_KEY = SECRET_KEY;
    try {
      const o = await org();
      const key = await adminKey(o);
      const res = await request(bare)
        .put(`${V1}/security/settings`)
        .set('X-Xenon-API-Key', key)
        .send({ mfaRequired: true })
        .expect(503);
      expect(res.body.error).to.equal('mfa_unavailable');
      const p = await person(o);
      const first = await request(bare)
        .post(`${V1}/auth/login`)
        .send({ email: p.email, password: PASSWORD })
        .expect(200);
      await request(bare)
        .post(`${V1}/auth/mfa/enroll`)
        .set(browser(first))
        .send({ password: PASSWORD })
        .expect(503);
    } finally {
      await new Promise((resolve) => bare.close(resolve));
    }
  });
});
