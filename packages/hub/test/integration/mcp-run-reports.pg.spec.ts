/**
 * `xenon_build_report` and `xenon_session_report` against a real Postgres, with the readers the
 * Hub wires into `/xenon/mcp`: one organisation never reads another's build or session, and what
 * ran on a device a team pool hides (ADR-0038) is left out, or answered like something that never
 * existed, except to the session's creator. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { randomUUID } from 'crypto';
import { expect } from 'chai';
import { ArtifactService } from '../../src/artifacts/ArtifactService';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceSetService } from '../../src/device/DeviceSetService';
import { SelectorHealthService } from '../../src/healing/SelectorHealthService';
import { ToolRefusal } from '../../src/mcp/refusal';
import { buildReport, sessionFinder, sessionReport } from '../../src/mcp/runReports';
import type { ReportReaders } from '../../src/mcp/runReports';
import { RunHistory } from '../../src/session/RunHistory';
import { SessionCrashService } from '../../src/session/SessionCrashService';
import { TeamService } from '../../src/teams/TeamService';
import { TeamVisibility } from '../../src/teams/TeamVisibility';
import { TestCaseReads } from '../../src/testcases/TestCaseReads';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_A = DEFAULT_ORG_ID;
const ORG_B = 'org_reports_b';
const BUILD = 'b1';
/** Every session of it ran on the hidden device, started by someone else. */
const HIDDEN_BUILD = 'hidden-only';
/** The device the team pool of org A hides. */
const D = 'pixel-hidden';
const OPEN = 'pixel-open';
const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

(TEST_DATABASE_URL ? describe : describe.skip)('MCP run reports (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let readers: ReportReaders;
  /** Engineer of A, on no team: D is hidden from them. */
  let engineer: Principal;
  /** Engineer of A on the pool's team. */
  let teammate: Principal;
  let admin: Principal;
  let adminB: Principal;

  async function person(
    orgId: string,
    name: string,
    role: 'engineer' | 'org_admin',
  ): Promise<Principal> {
    const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
    await db.membership.create({ data: { userId: user.id, organizationId: orgId, role } });
    return {
      orgId,
      actor: { type: 'user', id: user.id },
      role,
      platformAdmin: false,
      scopes: 'all',
      via: 'key',
    };
  }

  /** A finished run and the request that records who started it. */
  async function run(
    id: string,
    by: Principal,
    o: { build?: string; udid?: string; status?: string; minute: number },
  ) {
    const buildName = o.build ?? BUILD;
    const buildId = `${by.orgId}:${buildName}`;
    await db.build.upsert({
      where: { id: buildId },
      create: { id: buildId, name: buildName, organizationId: by.orgId },
      update: {},
    });
    await db.sessionRequest.create({
      data: {
        id,
        organizationId: by.orgId,
        state: 'ENDED',
        capabilities: {},
        leaseTtlMs: 60_000,
        deadlineAt: at(60),
        createdByType: by.actor.type,
        createdById: by.actor.id,
      },
    });
    const failed = o.status === 'failed';
    await db.session.create({
      data: {
        id,
        organizationId: by.orgId,
        buildId,
        name: id,
        status: o.status ?? 'success',
        desiredCapabilities: '{}',
        sessionCapabilities: '{}',
        nodeId: 'node-1',
        hasLiveVideo: false,
        startTime: at(o.minute),
        endTime: at(o.minute + 1),
        failureReason: failed ? `${id} failed` : null,
        failureCategory: failed ? 'ELEMENT_NOT_FOUND' : null,
        deviceUdid: o.udid ?? OPEN,
        deviceName: o.udid ?? OPEN,
        devicePlatform: 'android',
        deviceVersion: '15',
      },
    });
  }

  /** One failed command, crash, heal and artifact, so each reader has a row to read. */
  async function evidence(sessionId: string, orgId: string, udid: string) {
    await db.sessionCommand.create({
      data: {
        id: randomUUID(),
        organizationId: orgId,
        sessionId,
        seq: 0,
        kind: 'command',
        method: 'POST',
        path: '/element',
        name: 'find element',
        status: 404,
        error: 'no such element',
        message: 'nothing matched',
        startedAt: at(0),
        durationMs: 12,
      },
    });
    await db.sessionCrash.create({
      data: {
        organizationId: orgId,
        sessionId,
        kind: 'crash',
        process: 'com.example.app',
        app: true,
        at: at(0),
        summary: 'java.lang.IllegalStateException',
        source: 'logcat',
      },
    });
    await db.healingEvent.create({
      data: {
        organizationId: orgId,
        sessionId,
        appId: 'com.example.app',
        platform: 'android',
        deviceUdid: udid,
        command: 'findElement',
        strategy: 'id',
        selector: 'login',
        healedStrategy: 'xpath',
        healedSelector: '//android.widget.Button',
        confidence: 0.9,
        tier: 'Fuzzy XML',
        durationMs: 100,
      },
    });
    const artifactId = randomUUID();
    await db.artifact.create({
      data: {
        id: artifactId,
        organizationId: orgId,
        sessionId,
        kind: 'screenshot',
        status: 'AVAILABLE',
        name: 'failure.png',
        objectKey: `orgs/${orgId}/artifacts/${artifactId}`,
        contentType: 'image/png',
        sizeBytes: BigInt(4),
        sha256: '0'.repeat(64),
        createdByType: 'node',
        createdById: 'test',
        completedAt: at(1),
      },
    });
  }

  before(async () => {
    testDb = createTestDb('mcp_run_reports_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: ORG_B },
      create: { id: ORG_B, name: 'Reports B', slug: 'reports-b' },
      update: {},
    });
    engineer = await person(ORG_A, 'engineer', 'engineer');
    teammate = await person(ORG_A, 'teammate', 'engineer');
    admin = await person(ORG_A, 'admin', 'org_admin');
    adminB = await person(ORG_B, 'admin-b', 'org_admin');

    for (const udid of [D, OPEN]) {
      await db.device.create({
        data: {
          udid,
          host: 'mac-1',
          nodeId: 'node-1',
          name: udid,
          platform: 'android',
          sdk: '15',
          organizationId: ORG_A,
        },
      });
    }
    const team = await new TeamService(db).create(ORG_A, {
      name: 'payments',
      members: [{ type: 'user', id: teammate.actor.id }],
    });
    await new DeviceSetService(db).create(ORG_A, 'pool', {
      name: 'pay-pool',
      devices: [D],
      members: [{ type: 'team', id: team.id }],
    });

    // b1 in A: both runs on D, a passing one by the engineer who cannot otherwise see D and a
    // failed one by a teammate.
    await run('a-engineer-own', engineer, { udid: D, minute: 0 });
    await run('a-hidden-failed', teammate, { udid: D, status: 'failed', minute: 5 });
    // The same name in B.
    await run('b-only', adminB, { status: 'failed', minute: 2 });
    await run('a-secret', teammate, {
      build: HIDDEN_BUILD,
      udid: D,
      status: 'failed',
      minute: 20,
    });
    await run('a-open', admin, { build: 'open-build', minute: 25 });
    await run('b-nightly', adminB, { build: 'b-nightly-build', minute: 30 });
    await evidence('a-hidden-failed', ORG_A, D);
    await evidence('b-only', ORG_B, OPEN);

    // The readers as server.ts wires them into the MCP tools; no artifact store is needed to list.
    readers = {
      runs: new RunHistory(db),
      visibility: new TeamVisibility(db),
      sessions: sessionFinder(db),
      timeline: new CommandTimeline(db),
      crashes: new SessionCrashService({ db }),
      artifacts: new ArtifactService(db, null, null),
      healing: new SelectorHealthService({ db }),
      testCases: new TestCaseReads(db),
    };
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  async function refusal(p: Promise<unknown>): Promise<ToolRefusal> {
    try {
      await p;
    } catch (err) {
      if (err instanceof ToolRefusal) return err;
      throw err;
    }
    throw new Error('expected a refusal, got a report');
  }

  /** The refusal for `name` must be the one for something that never existed. */
  async function expectAsMissing(report: (name: string) => Promise<unknown>, name: string) {
    const missing = `missing-${randomUUID()}`;
    const onIt = await refusal(report(name));
    const onNothing = await refusal(report(missing));
    expect(onIt.error).to.equal('not_found');
    expect(onNothing.error).to.equal('not_found');
    expect(onIt.message.split(name).join('<id>')).to.equal(
      onNothing.message.split(missing).join('<id>'),
    );
  }

  const idsOf = (report: { sessions: { id: string }[] }) => report.sessions.map((s) => s.id);

  describe('between organisations', () => {
    it('keeps two builds of the same name apart', async () => {
      const a = await buildReport(readers, admin, BUILD);
      const b = await buildReport(readers, adminB, BUILD);

      expect(a.totals).to.include({ total: 2, passed: 1, failed: 1 });
      expect(idsOf(a)).to.deep.equal(['a-hidden-failed', 'a-engineer-own']);
      expect(b.totals).to.include({ total: 1, passed: 0, failed: 1 });
      expect(idsOf(b)).to.deep.equal(['b-only']);
      expect(b.devices.map((d) => d.name)).to.deep.equal([OPEN]);
    });

    it("answers another organisation's build like a build that never existed", async () => {
      await expectAsMissing((name) => buildReport(readers, admin, name), 'b-nightly-build');
      expect((await buildReport(readers, adminB, 'b-nightly-build')).totals.total).to.equal(1);
    });

    it("answers another organisation's session like a session that never existed", async () => {
      await expectAsMissing((id) => sessionReport(readers, admin, id), 'b-only');
      expect((await sessionReport(readers, adminB, 'b-only')).id).to.equal('b-only');
    });
  });

  describe('team pools', () => {
    it('shows the run on the hidden device to a team member and to an org admin', async () => {
      for (const p of [teammate, admin]) {
        const report = await buildReport(readers, p, BUILD);

        expect(report.totals).to.include({ total: 2, passed: 1, failed: 1 });
        expect(idsOf(report)).to.deep.equal(['a-hidden-failed', 'a-engineer-own']);
        expect(report.devices).to.have.length(1);
        expect(report.devices[0]).to.include({ name: D, total: 2, failed: 1 });
        expect((await sessionReport(readers, p, 'a-hidden-failed')).id).to.equal('a-hidden-failed');
      }
    });

    it("leaves another person's run on a hidden device out, and keeps the creator's own", async () => {
      const report = await buildReport(readers, engineer, BUILD);

      expect(idsOf(report)).to.deep.equal(['a-engineer-own']);
      expect(report.totals).to.include({ total: 1, passed: 1, failed: 0, running: 0 });
      expect(report.devices).to.have.length(1);
      expect(report.devices[0]).to.include({ name: D, total: 1, failed: 0 });
      expect((await sessionReport(readers, engineer, 'a-engineer-own')).id).to.equal(
        'a-engineer-own',
      );
    });

    it("still shows another person's run on a device no team pool hides", async () => {
      expect(idsOf(await buildReport(readers, engineer, 'open-build'))).to.deep.equal(['a-open']);
      expect((await sessionReport(readers, engineer, 'a-open')).id).to.equal('a-open');
    });

    it('answers that run like a session that never existed', async () => {
      await expectAsMissing((id) => sessionReport(readers, engineer, id), 'a-hidden-failed');
    });

    it('answers a build that ran only on hidden devices like one that never existed', async () => {
      await expectAsMissing((name) => buildReport(readers, engineer, name), HIDDEN_BUILD);
      expect((await buildReport(readers, teammate, HIDDEN_BUILD)).totals.total).to.equal(1);
    });

    it("gives the failure detail of the creator's own failed run on a hidden device", async () => {
      await run('a-own', engineer, {
        build: 'own-build',
        udid: D,
        status: 'failed',
        minute: 40,
      });
      await run('a-other', teammate, {
        build: 'own-build',
        udid: D,
        status: 'failed',
        minute: 41,
      });
      await evidence('a-own', ORG_A, D);

      const build = await buildReport(readers, engineer, 'own-build');
      expect(idsOf(build)).to.deep.equal(['a-own']);
      expect(build.totals).to.include({ total: 1, failed: 1 });
      expect(build.devices.map((d) => d.name)).to.deep.equal([D]);
      expect(build.sessions[0].failure?.crashes).to.deep.equal({ crash: 1, anr: 0 });

      expect((await sessionReport(readers, engineer, 'a-own')).id).to.equal('a-own');
    });
  });

  describe('test cases', () => {
    /** One attempt in a build as the readers find it (its row's id, whatever its form). */
    async function attempt(
      orgId: string,
      buildName: string,
      testId: string,
      status: string,
      o: { attempt?: number; session?: string; message?: string } = {},
    ) {
      const id = randomUUID();
      await db.testCase.create({
        data: {
          id,
          organizationId: orgId,
          buildId: `${orgId}:${buildName}`,
          testId,
          variant: 'android',
          attempt: o.attempt ?? 1,
          status,
          source: o.session ? 'session' : 'report',
          startedAt: at(0),
          endedAt: at(1),
          failureMessage: o.message ?? null,
        },
      });
      if (o.session) {
        await db.testCaseSession.create({
          data: { id: randomUUID(), organizationId: orgId, testCaseId: id, sessionId: o.session },
        });
      }
    }

    it('adds the test counts and the failed test ids, never their messages', async () => {
      await run('a-tests', admin, { build: 'tests-build', minute: 60 });
      for (let i = 0; i < 55; i++) {
        await attempt(ORG_A, 'tests-build', `Fail#t${String(i).padStart(2, '0')}`, 'failed', {
          message: 'secret failure text',
        });
      }
      await attempt(ORG_A, 'tests-build', 'Flaky#t', 'failed', { session: 'a-tests' });
      await attempt(ORG_A, 'tests-build', 'Flaky#t', 'passed', { attempt: 2, session: 'a-tests' });

      const report = await buildReport(readers, admin, 'tests-build');
      expect(report.tests).to.deep.include({
        total: 56,
        passed: 1,
        failed: 55,
        skipped: 0,
        notRun: 0,
        running: 0,
        unknown: 0,
        flaky: 1,
        failedIdsTruncated: true,
      });
      expect(report.tests!.failedIds).to.have.length(50);
      expect(report.tests!.failedIds[0]).to.equal('Fail#t00');
      expect(JSON.stringify(report)).to.not.contain('secret failure text');
      // Nothing else in the report moved.
      expect(report.totals).to.include({ total: 1, passed: 1, failed: 0 });
    });

    it('says tests null for a build with no test case', async () => {
      expect((await buildReport(readers, admin, 'open-build')).tests).to.equal(null);
    });

    it('leaves out a test made only of a session the caller may not see', async () => {
      await attempt(ORG_A, BUILD, 'Hidden#t', 'failed', { session: 'a-hidden-failed' });
      expect((await buildReport(readers, engineer, BUILD)).tests).to.equal(null);
      expect((await buildReport(readers, teammate, BUILD)).tests).to.deep.include({
        total: 1,
        failed: 1,
        failedIds: ['Hidden#t'],
        failedIdsTruncated: false,
      });
      await db.testCaseSession.deleteMany({ where: { sessionId: 'a-hidden-failed' } });
      await db.testCase.deleteMany({ where: { testId: 'Hidden#t' } });
    });
  });

  describe('the stored evidence', () => {
    it("finds the first failure and the tail without the rest, and says when it's full", async () => {
      await run('a-long', admin, { build: 'long-build', status: 'failed', minute: 50 });
      const timeline = new CommandTimeline(db, { maxPerSession: 8 });
      const cursor = timeline.cursor(ORG_A, 'a-long');
      const record = (kind: 'command' | 'status', name: string, status: number | null = 200) =>
        timeline.record(cursor, { kind, name, status, startedAt: at(50), durationMs: 1 });
      record('command', 'click');
      record('status', 'session ended', null);
      record('status', 'failed', null);
      record('command', 'find element', 404);
      record('command', 'source');

      const short = await timeline.outline(ORG_A, 'a-long', 2);
      expect(short!.firstFailure).to.include({ seq: 2, name: 'failed' });
      expect(short!.recent.map((c) => c.seq)).to.deep.equal([3, 4]);
      expect(short!.full).to.equal(false);

      for (let i = 0; i < 5; i++) record('command', 'click');
      expect((await timeline.outline(ORG_A, 'a-long', 2))!.full).to.equal(true);
      expect(await timeline.outline(ORG_B, 'a-long', 2)).to.equal(null);
    });

    it("reads one session's timeline, crashes, heals and artifacts", async () => {
      const report = await sessionReport(readers, admin, 'a-hidden-failed');

      expect(report.build).to.equal(BUILD);
      expect(report.failure).to.include({
        reason: 'a-hidden-failed failed',
        category: 'ELEMENT_NOT_FOUND',
      });
      expect(report.firstFailure).to.include({ name: 'find element', error: 'no such element' });
      expect(report.recent).to.have.length(1);
      expect(report.crashes).to.deep.equal([
        {
          kind: 'crash',
          process: 'com.example.app',
          app: true,
          at: at(0).toISOString(),
          summary: 'java.lang.IllegalStateException',
        },
      ]);
      expect(report.heals).to.deep.equal([
        {
          selector: 'login',
          strategy: 'id',
          tier: 'Fuzzy XML',
          healedSelector: '//android.widget.Button',
          healedStrategy: 'xpath',
        },
      ]);
      expect(report.status).to.equal('failed');
      expect(report.timelineTruncated).to.equal(false);
      expect(report.artifacts).to.have.length(1);
      expect(report.artifacts[0]).to.include({
        kind: 'screenshot',
        name: 'failure.png',
        sizeBytes: 4,
      });
    });
  });
});
