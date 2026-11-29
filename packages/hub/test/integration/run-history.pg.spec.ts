/**
 * The Sessions and Builds pages' reads (EXE-012, EXE-019) against a real Postgres: filters,
 * totals, builds and export, one organisation at a time. Skipped unless XENON_TEST_DATABASE_URL
 * is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { RunHistory, sessionsCsv } from '../../src/session/RunHistory';
import { TEST_DATABASE_URL, createTestDb, type TestDb } from '../support/testDb';

const A = DEFAULT_ORG_ID;
const B = 'org_runs_b';
const T0 = new Date('2026-11-20T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Session history reads (real Postgres)',
  function () {
    this.timeout(60_000);
    let testDb: TestDb;
    let db: any;
    let runs: RunHistory;

    before(async () => {
      testDb = createTestDb('run_history_test');
      db = testDb.db;
      runs = new RunHistory(db);
      await db.organization.upsert({
        where: { id: B },
        create: { id: B, name: 'B', slug: 'runs-b' },
        update: {},
      });
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    /** Build ids as SessionHistory writes them: the default organisation's has no organisation. */
    const buildId = (org: string, name: string) =>
      org === DEFAULT_ORG_ID ? `build:${name}` : `build@${org}:${name}`;

    async function session(
      id: string,
      o: {
        org?: string;
        status?: string;
        build?: string;
        start?: Date;
        end?: Date | null;
        name?: string;
        tags?: string | null;
        failure?: string;
        recorded?: boolean;
        caps?: string;
        device?: { udid: string; name: string; platform?: string };
      } = {},
    ) {
      const org = o.org ?? A;
      if (o.build) {
        await db.build.upsert({
          where: { id: buildId(org, o.build) },
          create: { id: buildId(org, o.build), name: o.build, organizationId: org },
          update: {},
        });
      }
      await db.session.create({
        data: {
          id,
          organizationId: org,
          buildId: o.build ? buildId(org, o.build) : null,
          name: o.name ?? null,
          status: o.status ?? 'success',
          desiredCapabilities: o.caps ?? '{}',
          sessionCapabilities: o.caps ?? '{}',
          nodeId: 'node-1',
          hasLiveVideo: false,
          startTime: o.start ?? T0,
          endTime: o.end === undefined ? at(1) : o.end,
          failureReason: o.failure ?? null,
          videoRecordingEnabled: o.recorded ?? true,
          deviceUdid: o.device?.udid ?? 'pixel',
          devicePlatform: o.device?.platform ?? 'android',
          deviceVersion: '17',
          deviceName: o.device?.name ?? 'Pixel 9',
          tags: o.tags === undefined ? null : o.tags,
        },
      });
    }

    beforeEach(async () => {
      await db.session.deleteMany();
      await db.build.deleteMany();
    });

    it('narrows to recorded or unrecorded sessions on request', async () => {
      await session('r1', { recorded: true });
      await session('r2', { recorded: false });
      await session('r3', { recorded: true });
      const ids = async (recorded?: boolean) =>
        (await runs.list(A, recorded === undefined ? {} : { recorded })).sessions
          .map((x) => x.id)
          .sort();
      expect(await ids(true)).to.deep.equal(['r1', 'r3']);
      expect(await ids(false)).to.deep.equal(['r2']);
      expect(await ids()).to.deep.equal(['r1', 'r2', 'r3']);
      expect((await runs.summary(A, { recorded: true })).current.total).to.equal(2);
    });

    it('buckets the legacy statuses with the v1 ones, in filters and counts alike', async () => {
      const statuses = [
        'success',
        'passed',
        'ended',
        'failed',
        'error',
        'timeout',
        'running',
        'unmarked',
      ];
      for (const [i, status] of statuses.entries()) {
        await session(`s${i}`, {
          status,
          start: at(i),
          end: status === 'running' ? null : at(i + 1),
        });
      }
      const ids = async (status: string) =>
        (await runs.list(A, { status: status as any })).sessions.map((s) => s.status).sort();
      expect(await ids('passed')).to.deep.equal(['ended', 'passed', 'success']);
      expect(await ids('failed')).to.deep.equal(['error', 'failed', 'timeout']);
      expect(await ids('running')).to.deep.equal(['running']);
      expect(await ids('other')).to.deep.equal(['unmarked']);
      const summary = await runs.summary(A, {});
      expect(summary.current).to.include({ total: 8, passed: 3, failed: 3, running: 1, other: 1 });
      expect(summary.current.medianDurationMs).to.equal(60_000);
      expect(summary.runningNow).to.equal(1);
      expect(summary.previous).to.equal(null);
    });

    it('pages by start time and id, so sessions that started together are neither lost nor repeated', async () => {
      for (const id of ['a', 'b', 'c', 'd', 'e']) await session(id, { start: T0 });
      await session('later', { start: at(5) });
      const seen: string[] = [];
      let cursor: { before?: Date; beforeId?: string } = {};
      for (let i = 0; i < 5; i++) {
        const page = await runs.list(A, { limit: 2, ...cursor });
        seen.push(...page.sessions.map((s) => s.id));
        if (!page.nextBefore) break;
        cursor = { before: new Date(page.nextBefore), beforeId: page.nextBeforeId! };
      }
      expect(seen).to.deep.equal(['later', 'e', 'd', 'c', 'b', 'a']);
    });

    it('keeps each organisation to its own sessions and builds, with the same build name in both', async () => {
      await session('a1', { build: 'nightly', status: 'failed' });
      await session('a2', { build: 'nightly', status: 'success', start: at(2) });
      await session('b1', { org: B, build: 'nightly', status: 'success' });
      expect((await runs.list(A, { build: 'nightly' })).sessions.map((s) => s.id)).to.have.members([
        'a1',
        'a2',
      ]);
      expect((await runs.list(B, { build: 'nightly' })).sessions.map((s) => s.id)).to.deep.equal([
        'b1',
      ]);
      const [own] = (await runs.builds(A)).builds;
      expect(own).to.include({ name: 'nightly', total: 2, failed: 1, passed: 1, status: 'failed' });
      expect(await runs.build(B, 'nightly')).to.include({ total: 1, status: 'passed' });
      expect(await runs.build(B, 'nope')).to.equal(null);
      expect((await runs.summary(B, { build: 'nightly' })).current.total).to.equal(1);
      expect((await runs.export(B, {})).sessions.map((s) => s.id)).to.deep.equal(['b1']);
    });

    it('marks a build running while one of its sessions runs, and pages builds by last activity', async () => {
      await session('r', { build: 'pr-12', status: 'running', end: null, start: at(30) });
      await session('p', { build: 'pr-11', start: at(20) });
      await session('q', { build: 'pr-10', start: at(10) });
      const first = await runs.builds(A, { limit: 2 });
      expect(first.builds.map((b) => [b.name, b.status])).to.deep.equal([
        ['pr-12', 'running'],
        ['pr-11', 'passed'],
      ]);
      const next = await runs.builds(A, {
        limit: 2,
        before: new Date(first.nextBefore!),
        beforeName: first.nextBeforeName!,
      });
      expect(next.builds.map((b) => b.name)).to.deep.equal(['pr-10']);
      expect((await runs.builds(A, { q: '1_' })).builds).to.deep.equal([]);
      expect((await runs.builds(A, { q: 'pr-1' })).builds).to.have.length(3);
      expect((await runs.builds(A, { since: at(15) })).builds.map((b) => b.name)).to.deep.equal([
        'pr-12',
        'pr-11',
      ]);
    });

    it("lists a build's devices with their results, and narrows sessions to one of them", async () => {
      const pixel = { udid: 'pixel', name: 'Pixel 9' };
      const iphone = { udid: 'iph-1', name: 'iPhone 15', platform: 'ios' };
      await session('m1', { build: 'checkout', device: pixel, status: 'success', start: at(1) });
      await session('m2', { build: 'checkout', device: pixel, status: 'failed', start: at(2) });
      await session('m3', { build: 'checkout', device: iphone, status: 'success', start: at(3) });
      await session('other', { build: 'nightly', device: iphone, start: at(4) });
      const build = await runs.build(A, 'checkout');
      expect(
        build!.devices!.map((d) => [d.udid, d.name, d.total, d.failed, d.passed]),
      ).to.deep.equal([
        ['pixel', 'Pixel 9', 2, 1, 1],
        ['iph-1', 'iPhone 15', 1, 0, 1],
      ]);
      expect(
        (await runs.list(A, { build: 'checkout', device: 'iph-1' })).sessions.map((s) => s.id),
      ).to.deep.equal(['m3']);
      expect(
        (await runs.summary(A, { build: 'checkout', device: 'pixel' })).current,
      ).to.deep.include({ total: 2, failed: 1, passed: 1 });
      // The list of builds stays light: devices only come with one build.
      expect((await runs.builds(A)).builds[0].devices).to.equal(undefined);
      // Another organisation sees none of it.
      expect(await runs.build(B, 'checkout')).to.equal(null);
    });

    it('gives the days of a range and the commonest failure categories for its chart', async () => {
      const day = (n: number) => new Date(Date.UTC(2026, 10, 20 + n, 12));
      await session('d1', { status: 'success', start: day(0) });
      await session('d2', { status: 'failed', start: day(0), failure: 'x' });
      await session('d3', { status: 'failed', start: day(1), failure: 'y' });
      await db.session.updateMany({
        where: { id: { in: ['d2', 'd3'] } },
        data: { failureCategory: 'ELEMENT_NOT_FOUND' },
      });
      const s = await runs.summary(A, { since: day(-1) });
      expect(s.daily).to.deep.equal([
        { day: '2026-11-20', passed: 1, failed: 1 },
        { day: '2026-11-21', passed: 0, failed: 1 },
      ]);
      expect(s.failureCategories).to.deep.equal([{ category: 'ELEMENT_NOT_FOUND', count: 2 }]);
      // A reason's list is its category exactly, not a text match: a reason that only says the
      // words is left out.
      await session('d4', { status: 'failed', start: day(1), failure: 'ELEMENT_NOT_FOUND text' });
      expect(
        (await runs.list(A, { category: 'ELEMENT_NOT_FOUND' })).sessions.map((x) => x.id).sort(),
      ).to.deep.equal(['d2', 'd3']);
      expect((await runs.summary(A, { category: 'ELEMENT_NOT_FOUND' })).current.total).to.equal(2);
      // All time draws no chart.
      expect((await runs.summary(A, {})).daily).to.equal(null);
      // Another organisation sees none of it.
      expect((await runs.summary(B, { since: day(-1) })).failureCategories).to.deep.equal([]);
    });

    it('filters by an exact tag, and a row with malformed tags only reads as untagged', async () => {
      await session('t1', { tags: JSON.stringify(['smoke', 'login']) });
      await session('t2', { tags: JSON.stringify(['smoke-extended']), start: at(1) });
      await session('bad', { tags: '{not json', start: at(2) });
      expect((await runs.list(A, { tag: 'smoke' })).sessions.map((s) => s.id)).to.deep.equal([
        't1',
      ]);
      const all = await runs.list(A, {});
      expect(all.sessions.find((s) => s.id === 'bad')!.tags).to.deep.equal([]);
      expect(all.sessions).to.have.length(3);
    });

    it('searches what a row shows, literally, and never the capabilities', async () => {
      await session('cap', {
        name: 'Checkout 100%',
        failure: 'button_x not found',
        caps: JSON.stringify({ 'appium:password': 'hunter2' }),
      });
      await session('other', { name: 'Login', start: at(1) });
      expect((await runs.list(A, { q: 'hunter2' })).sessions).to.deep.equal([]);
      expect((await runs.list(A, { q: '100%' })).sessions.map((s) => s.id)).to.deep.equal(['cap']);
      expect((await runs.list(A, { q: 'button_' })).sessions.map((s) => s.id)).to.deep.equal([
        'cap',
      ]);
      expect((await runs.list(A, { q: 'n_x' })).sessions.map((s) => s.id)).to.deep.equal(['cap']);
      expect((await runs.list(A, { q: '_' })).sessions.map((s) => s.id)).to.deep.equal(['cap']);
      const exported = await runs.export(A, {});
      expect(JSON.stringify(exported)).to.not.contain('hunter2');
    });

    it('compares a range with the one just before it, and counts running sessions whatever the range', async () => {
      await session('old-pass', { start: at(-30) });
      await session('old-fail', { status: 'failed', start: at(-20) });
      await session('new-pass', { start: at(10) });
      await session('stuck', { status: 'running', end: null, start: at(-500) });
      const summary = await runs.summary(A, { since: at(0), until: at(60) });
      expect(summary.current).to.include({ total: 1, passed: 1, failed: 0 });
      expect(summary.previous).to.include({ total: 2, passed: 1, failed: 1 });
      expect(summary.runningNow).to.equal(1);
    });

    it('exports what the list shows as CSV, with formulas neutralised', async () => {
      await session('x', {
        name: '=HYPERLINK("http://evil")',
        failure: 'said "no", then left',
        status: 'failed',
        tags: JSON.stringify(['a', 'b']),
      });
      const csv = sessionsCsv((await runs.export(A, {})).sessions);
      const [header, row] = csv.trim().split('\r\n');
      expect(header).to.equal(
        'id,build,name,status,result,failure_reason,device_platform,device_version,device_name,device_udid,started_at,ended_at,duration_ms,tags,failure_category,performance',
      );
      expect(row).to.contain(`"'=HYPERLINK(""http://evil"")"`);
      expect(row).to.contain('"said ""no"", then left"');
      expect(row).to.contain(',failed,failed,');
      expect(row).to.contain(',60000,a b,');
    });
  },
);
