/**
 * Manual sessions (the dashboard's take control): the keep rule and the migration's backfill,
 * against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import type { AuditEventInput, AuditSink } from '../../src/audit/AuditService';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';
import {
  ManualNotKeptError,
  ManualSessions,
  NotSessionCreatorError,
  UNKEPT_MANUAL_SQL,
} from '../../src/session/manualSessions';
import { BACKFILL_SQL } from '../support/manualBackfill';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER_ORG = 'org_manual_other';

function principal(id: string, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: ORG,
    actor: { type: 'user', id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'cookie',
    ...extra,
  };
}

const TESTER = principal('tester');
const ADMIN = principal('admin', { role: 'org_admin', scopes: ['devices:maintain'] });

class RecordingSink implements AuditSink {
  events: AuditEventInput[] = [];
  async record(event: AuditEventInput): Promise<void> {
    this.events.push(event);
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)('Manual sessions (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let audit: RecordingSink;
  let manual: ManualSessions;

  before(async () => {
    testDb = createTestDb('manual_sessions');
    db = testDb.db;
    await db.organization.create({
      data: { id: OTHER_ORG, name: 'Other', slug: 'org-manual-other' },
    });
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionCommand.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    audit = new RecordingSink();
    manual = new ManualSessions(db, audit);
  });

  /** A session row and its request, as a lease-only session leaves them. */
  async function seed(
    id: string,
    opts: {
      origin?: 'test' | 'manual';
      name?: string;
      org?: string;
      creator?: string;
      endTime?: Date | null;
      kind?: string;
      groupId?: string | null;
    } = {},
  ): Promise<void> {
    const org = opts.org ?? ORG;
    await db.sessionRequest.create({
      data: {
        id,
        state: 'ENDED',
        capabilities: {},
        leaseTtlMs: 120_000,
        organizationId: org,
        createdByType: 'user',
        createdById: opts.creator ?? 'tester',
        deadlineAt: new Date(Date.now() + 60_000),
        kind: opts.kind ?? 'session',
        groupId: opts.groupId ?? null,
        groupIndex: opts.groupId ? 0 : null,
      },
    });
    await db.session.create({
      data: {
        id,
        name: opts.name ?? 'Manual control',
        status: 'running',
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'node-1',
        hasLiveVideo: false,
        deviceUdid: 'pixel-9',
        devicePlatform: 'android',
        deviceVersion: '17',
        organizationId: org,
        endTime: opts.endTime ?? null,
      },
    });
    if (opts.origin) {
      await db.$executeRawUnsafe(`UPDATE "Session" SET origin = $1 WHERE id = $2`, opts.origin, id);
    }
  }

  async function row(id: string): Promise<any> {
    const [r] = await db.$queryRawUnsafe(
      `SELECT origin, kept_at, kept_by_type, kept_by_id, kept_reason FROM "Session" WHERE id = $1`,
      id,
    );
    return r;
  }

  it('builds the one unkept fragment every reader shares', () => {
    expect(UNKEPT_MANUAL_SQL('s')).to.equal(`(s.origin = 'manual' AND s.kept_at IS NULL)`);
  });

  it('keep sets kept_at, kept_by and reason once and audits session.keep', async () => {
    await seed('s1', { origin: 'manual' });
    expect(await manual.isUnkept('s1', ORG)).to.equal(true);

    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal('kept');
    const kept = await row('s1');
    expect(kept.kept_at).to.be.instanceOf(Date);
    expect(kept).to.include({ kept_by_type: 'user', kept_by_id: 'tester', kept_reason: 'keep' });
    expect(await manual.isUnkept('s1', ORG)).to.equal(false);

    expect(await manual.keep(TESTER, 's1', 'recording')).to.equal('already');
    expect((await row('s1')).kept_reason).to.equal('keep');

    expect(audit.events).to.have.length(1);
    expect(audit.events[0]).to.deep.include({
      orgId: ORG,
      action: 'session.keep',
      target: { type: 'session', id: 's1' },
      detail: { reason: 'keep' },
    });
    expect(audit.events[0].actor).to.include({ type: 'user', id: 'tester' });
  });

  it('keep by an org admin who did not create it throws NotSessionCreatorError', async () => {
    await seed('s1', { origin: 'manual' });
    let thrown: unknown;
    try {
      await manual.keep(ADMIN, 's1', 'keep');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).to.be.instanceOf(NotSessionCreatorError);
    expect((thrown as NotSessionCreatorError).code).to.equal('not_session_creator');
    expect((await row('s1')).kept_at).to.equal(null);
    expect(audit.events).to.have.length(0);
  });

  it("keep of another organisation's session returns null", async () => {
    await seed('s1', { origin: 'manual', org: OTHER_ORG });
    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal(null);
    expect((await row('s1')).kept_at).to.equal(null);
    expect(await manual.isUnkept('s1', ORG)).to.equal(false);
  });

  it("keep of a test session returns 'not_manual' and changes nothing", async () => {
    await seed('s1', { name: 'login flow' });
    expect(await manual.keep(TESTER, 's1', 'keep')).to.equal('not_manual');
    expect(await row('s1')).to.include({ origin: 'test', kept_at: null, kept_reason: null });
    expect(audit.events).to.have.length(0);
  });

  it("keep holds the session row's lock until the caller's transaction ends", async () => {
    await seed('s1', { origin: 'manual' });
    await db.$transaction(async (tx: any) => {
      expect(await manual.keep(TESTER, 's1', 'keep', tx)).to.equal('kept');
      // What the purge sweeper does: a locked row is skipped, so it cannot delete a kept one.
      const visible = await db.$queryRawUnsafe(
        `SELECT id FROM "Session" WHERE id = 's1' FOR UPDATE SKIP LOCKED`,
      );
      expect(visible).to.have.length(0);
    });
    expect((await row('s1')).kept_reason).to.equal('keep');
  });

  it('beforeStore by the creator keeps with the given reason', async () => {
    await seed('s1', { origin: 'manual' });
    await manual.beforeStore(TESTER, 's1', 'screenshot');
    expect(await row('s1')).to.include({ kept_by_id: 'tester', kept_reason: 'screenshot' });
    expect(audit.events.map((e) => e.detail)).to.deep.equal([{ reason: 'screenshot' }]);
  });

  it('beforeStore by anyone else on an unkept session throws ManualNotKeptError and keeps nothing', async () => {
    await seed('s1', { origin: 'manual' });
    let thrown: unknown;
    try {
      await manual.beforeStore(ADMIN, 's1', 'mark');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).to.be.instanceOf(ManualNotKeptError);
    expect((thrown as ManualNotKeptError).code).to.equal('manual_not_kept');
    expect((await row('s1')).kept_at).to.equal(null);
    expect(audit.events).to.have.length(0);
  });

  it('beforeStore on a kept or test session is a no-op for anyone', async () => {
    await seed('kept', { origin: 'manual' });
    await manual.keep(TESTER, 'kept', 'keep');
    await seed('test', { name: 'login flow' });
    audit.events = [];

    for (const p of [TESTER, ADMIN]) {
      await manual.beforeStore(p, 'kept', 'bookmark');
      await manual.beforeStore(p, 'test', 'recording');
    }
    expect((await row('kept')).kept_reason).to.equal('keep');
    expect(await row('test')).to.include({ origin: 'test', kept_at: null });
    expect(audit.events).to.have.length(0);
  });

  it('backfill marks old Manual control lease-only rows without commands as manual and kept with reason backfill', async () => {
    const ended = new Date('2026-11-30T10:00:00.000Z');
    await seed('ended', { endTime: ended });
    await seed('running');
    await seed('grouped', { groupId: 'g1' });
    await seed('other-name', { name: 'login flow' });

    await db.$executeRawUnsafe(BACKFILL_SQL);

    expect(await row('ended')).to.deep.include({
      origin: 'manual',
      kept_at: ended,
      kept_reason: 'backfill',
    });
    const running = await row('running');
    expect(running).to.include({ origin: 'manual', kept_reason: 'backfill' });
    expect(running.kept_at).to.be.instanceOf(Date);
    expect(await row('grouped')).to.include({ origin: 'test', kept_at: null });
    expect(await row('other-name')).to.include({ origin: 'test', kept_at: null });
  });

  it('leaves a row named Manual control that has session_commands as a test', async () => {
    await seed('wd');
    await db.sessionCommand.create({
      data: {
        id: 'cmd-1',
        organizationId: ORG,
        sessionId: 'wd',
        seq: 0,
        kind: 'command',
        name: 'new session',
        startedAt: new Date(),
        durationMs: 5,
      },
    });

    await db.$executeRawUnsafe(BACKFILL_SQL);

    expect(await row('wd')).to.include({ origin: 'test', kept_at: null, kept_reason: null });
  });
});
