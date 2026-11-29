/** An SSO sign-in's session is capped at the organisation's SSO maximum, never lengthened. */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { SESSION_ABSOLUTE_MS, UserSessionService } from '../../src/auth/UserSessionService';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const HOUR = 3_600_000;

(TEST_DATABASE_URL ? describe : describe.skip)(
  'UserSessionService SSO cap (real Postgres)',
  function () {
    this.timeout(60_000);
    let testDb: TestDb;
    let db: any;
    let orgId: string;
    let userId: string;
    let clock: Date;
    let audit: any[];
    let sessions: UserSessionService;

    before(async () => {
      testDb = createTestDb('session_sso_cap');
      db = testDb.db;
    });
    after(async () => {
      await testDb.drop();
    });
    beforeEach(async () => {
      audit = [];
      clock = new Date('2026-11-28T10:00:00Z');
      orgId = `o_${randomUUID()}`;
      await db.organization.create({ data: { id: orgId, name: 'O', slug: `o-${randomUUID()}` } });
      const u = await db.user.create({ data: { email: `${randomUUID()}@x.io`, name: 'U' } });
      userId = u.id;
      await db.membership.create({ data: { userId, organizationId: orgId, role: 'viewer' } });
      sessions = new UserSessionService(db, {
        now: () => clock,
        audit: { record: async (e: any) => void audit.push(e) },
      });
    });

    it("an sso session's expiry is capped by maxAgeMs", async () => {
      const s = await sessions.create(userId, orgId, { method: 'sso', maxAgeMs: 8 * HOUR });
      expect(s.expiresAt.getTime()).to.equal(clock.getTime() + 8 * HOUR);
      const row = await db.userSession.findFirst({ where: { userId } });
      expect(row.expiresAt.getTime()).to.equal(clock.getTime() + 8 * HOUR);
    });

    it('a maxAgeMs above the absolute lifetime does not extend it', async () => {
      const s = await sessions.create(userId, orgId, { method: 'sso', maxAgeMs: 30 * 24 * HOUR });
      expect(s.expiresAt.getTime()).to.equal(clock.getTime() + SESSION_ABSOLUTE_MS);
    });

    it('without maxAgeMs the lifetime is unchanged', async () => {
      const s = await sessions.create(userId, orgId, {});
      expect(s.expiresAt.getTime()).to.equal(clock.getTime() + SESSION_ABSOLUTE_MS);
    });

    it('an sso session stops verifying at its cap', async () => {
      const s = await sessions.create(userId, orgId, { method: 'sso', maxAgeMs: HOUR });
      clock = new Date(clock.getTime() + HOUR - 1000);
      expect(await sessions.verify(s.token)).to.not.equal(null);
      clock = new Date(clock.getTime() + 1000);
      expect(await sessions.verify(s.token)).to.equal(null);
    });

    it('the sign-in is audited with method sso', async () => {
      await sessions.create(userId, orgId, { method: 'sso', maxAgeMs: HOUR });
      expect(audit).to.have.length(1);
      expect(audit[0].action).to.equal('auth.sign_in');
      expect(audit[0].detail).to.deep.equal({ method: 'sso' });
    });

    it('refuses a maxAgeMs that is not a positive number', async () => {
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        let err: unknown = null;
        try {
          await sessions.create(userId, orgId, { method: 'sso', maxAgeMs: bad });
        } catch (e) {
          err = e;
        }
        expect(err, String(bad)).to.be.instanceOf(Error);
      }
      expect(await db.userSession.count({ where: { userId } })).to.equal(0);
    });
  },
);
