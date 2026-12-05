import { expect } from 'chai';
import type { Principal } from '../../src/auth/principal';
import { ToolRefusal } from '../../src/mcp/tools';
import { buildReport, sessionReport, type ReportReaders } from '../../src/mcp/runReports';

const principal = (scopes: 'all' | string[], role = 'engineer') =>
  ({
    orgId: 'org_a',
    actor: { type: 'user', id: 'u1' },
    role,
    platformAdmin: false,
    scopes,
    via: 'oauth',
  }) as unknown as Principal;

const FULL = principal('all');
const NO_CONTROL = principal(['devices:read', 'artifacts:read']);

const summary = (i: number, status = 'failed') => ({
  id: `s${i}`,
  name: `test ${i}`,
  status,
  build: 'b1',
  startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 1000 - i)).toISOString(),
  endedAt:
    status === 'running' ? null : new Date(Date.UTC(2026, 0, 1, 0, 0, 1000 - i + 5)).toISOString(),
  failureReason: status === 'failed' ? `reason ${i}` : null,
  failureCategory: null,
  device: { udid: 'u', name: 'Pixel', platform: 'android', version: '14' },
  recording: false,
  tags: [],
});

interface Calls {
  buildScope?: unknown;
  listScope?: unknown;
  artifactHidden?: unknown;
}

function readers(
  o: {
    sessions?: any[];
    nextBefore?: string | null;
    build?: any;
    found?: any;
    hidden?: boolean;
    timeline?: any[];
    full?: boolean;
    crashes?: any[];
    artifacts?: any[];
    healing?: any[] | null;
  } = {},
  calls: Calls = {},
): ReportReaders {
  const sessions = o.sessions ?? [];
  const failed = sessions.filter((s) => s.status === 'failed').length;
  const running = sessions.filter((s) => s.status === 'running').length;
  return {
    runs: {
      async build(_org, name, scope) {
        calls.buildScope = scope;
        if (o.build === null) return null;
        return {
          name,
          status: 'failed',
          startedAt: 'a',
          lastActivityAt: 'b',
          total: sessions.length,
          passed: sessions.length - failed - running,
          failed,
          running,
          other: 0,
          overLimit: 0,
          devices: [
            {
              udid: 'u',
              name: 'Pixel',
              platform: 'android',
              total: 1,
              passed: 0,
              failed: 1,
              running: 0,
              other: 0,
              overLimit: 0,
            },
          ],
          ...o.build,
        } as any;
      },
      async list(_org, f) {
        calls.listScope = f?.scope;
        return { sessions, nextBefore: o.nextBefore ?? null, nextBeforeId: null } as any;
      },
    },
    visibility: {
      async runScope() {
        return { hidden: ['x'], actorType: 'user', actorId: 'u1' };
      },
      async sessionHidden() {
        return o.hidden ?? false;
      },
    },
    sessions: {
      async find(_org, id) {
        if (o.found === null) return null;
        const s = sessions.find((x) => x.id === id);
        return {
          status: s?.status ?? 'failed',
          failureReason: s?.failureReason ?? 'boom',
          failureCategory: null,
          aiAnalysis: null,
          startTime: new Date('2026-01-01T00:00:00Z'),
          endTime: new Date('2026-01-01T00:00:10Z'),
          build: 'b1',
          ...o.found,
        };
      },
    },
    // Which entry is the first failure is the timeline's own query: the Postgres suite checks it.
    timeline: {
      async outline(_org, _id, tail) {
        const all = o.timeline ?? [];
        return {
          firstFailure: all.find((e) => e.error !== null) ?? null,
          recent: all.slice(-tail),
          full: o.full ?? false,
        } as any;
      },
    },
    crashes: {
      async list() {
        return o.crashes ?? [];
      },
      async countByKind() {
        const of = (kind: string) => (o.crashes ?? []).filter((c) => c.kind === kind).length;
        return { crash: of('crash'), anr: of('anr') };
      },
    },
    artifacts: {
      async list(_org, f) {
        calls.artifactHidden = f?.hidden;
        return (o.artifacts ?? []) as any;
      },
    },
    healing:
      o.healing === null
        ? null
        : o.healing === undefined
          ? undefined
          : {
              async events() {
                return { events: o.healing as any[] };
              },
            },
  };
}

const entry = (seq: number, extra: object = {}) => ({
  id: `c${seq}`,
  seq,
  kind: 'command',
  at: '2026-01-01T00:00:00Z',
  durationMs: 5,
  method: 'POST',
  path: '/element',
  name: 'click',
  detail: null,
  status: 200,
  error: null,
  message: null,
  screenshotArtifactId: null,
  correlation: {},
  ...extra,
});

async function refusal(p: Promise<unknown>): Promise<ToolRefusal> {
  try {
    await p;
  } catch (e) {
    return e as ToolRefusal;
  }
  throw new Error('expected a refusal');
}

function keys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keys(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keys(x, out);
    }
  }
  return out;
}

describe('buildReport', () => {
  it('refuses an unknown build as not_found', async () => {
    const e = await refusal(buildReport(readers({ build: null }), FULL, 'nope'));
    expect(e).to.be.instanceOf(ToolRefusal);
    expect(e.error).to.equal('not_found');
  });

  it('gives failure detail to the 20 newest failed sessions only and says so', async () => {
    const sessions = Array.from({ length: 25 }, (_, i) => summary(i));
    const r = await buildReport(readers({ sessions }), FULL, 'b1');
    expect(r.sessions.filter((s) => s.failure).length).to.equal(20);
    expect(r.sessions[19].failure).to.exist;
    expect(r.sessions[20].failure).to.equal(undefined);
    expect(r.failuresTruncated).to.equal(true);
    expect(r.truncated).to.equal(false);
  });

  it('marks the report truncated when the list has more', async () => {
    const r = await buildReport(
      readers({ sessions: [summary(0, 'success')], nextBefore: 'x' }),
      FULL,
      'b1',
    );
    expect(r.truncated).to.equal(true);
    expect(r.failuresTruncated).to.equal(false);
  });

  it('cuts a long likely cause at 1000 characters', async () => {
    const r = await buildReport(
      readers({ sessions: [summary(0)], found: { aiAnalysis: 'x'.repeat(1500) } }),
      FULL,
      'b1',
    );
    expect(r.sessions[0].failure!.likelyCause!.length).to.equal(1000);
  });

  it('counts crashes and ANRs of a failed session, and cuts a long session name', async () => {
    const crashes = [{ kind: 'crash' }, { kind: 'crash' }, { kind: 'anr' }] as any[];
    const sessions = [{ ...summary(0), name: 'n'.repeat(2000) }];
    const r = await buildReport(readers({ sessions, crashes }), FULL, 'b1');
    expect(r.sessions[0].failure!.crashes).to.deep.equal({ crash: 2, anr: 1 });
    expect(r.sessions[0].name!.length).to.equal(1000);
  });

  it('reports a running build as not complete and keeps null causes present', async () => {
    const r = await buildReport(
      readers({ sessions: [summary(0, 'running'), summary(1)] }),
      FULL,
      'b1',
    );
    expect(r.running).to.equal(1);
    expect(r.complete).to.equal(false);
    expect(r.sessions[0].durationMs).to.equal(null);
    const f = r.sessions[1].failure!;
    expect(f).to.have.property('category', null);
    expect(f).to.have.property('likelyCause', null);
  });

  it('passes the team scope to both the build and the list reads', async () => {
    const calls: Calls = {};
    await buildReport(readers({ sessions: [summary(0)] }, calls), FULL, 'b1');
    expect(calls.buildScope).to.deep.equal({ hidden: ['x'], actorType: 'user', actorId: 'u1' });
    expect(calls.listScope).to.deep.equal(calls.buildScope);
  });

  it('carries no capabilities or URL keys', async () => {
    const r = await buildReport(
      readers({ sessions: [summary(0), summary(1, 'success')] }),
      FULL,
      'b1',
    );
    const k = keys(JSON.parse(JSON.stringify(r)));
    for (const bad of ['capabilities', 'url', 'desiredCapabilities'])
      expect(k.has(bad)).to.equal(false);
  });
});

describe('sessionReport', () => {
  it('answers not_found for a missing session', async () => {
    const e = await refusal(sessionReport(readers({ found: null }), FULL, 's1'));
    expect(e.error).to.equal('not_found');
  });

  it('answers not_found for a session hidden by team pools', async () => {
    const e = await refusal(sessionReport(readers({ hidden: true }), FULL, 's1'));
    expect(e.error).to.equal('not_found');
  });

  it("carries the timeline's first failure and tail, and says when the timeline filled up", async () => {
    const timeline = Array.from({ length: 40 }, (_, i) =>
      entry(i + 1, i + 1 === 3 ? { error: 'no such element' } : {}),
    );
    const r = await sessionReport(readers({ timeline }), FULL, 's1');
    expect(r.firstFailure!.seq).to.equal(3);
    expect(r.recent.length).to.equal(30);
    expect(r.recent[0].seq).to.equal(11);
    expect(r.timelineTruncated).to.equal(false);
    expect((await sessionReport(readers({ full: true }), FULL, 's1')).timelineTruncated).to.equal(
      true,
    );
  });

  it("gives the session's status bucket, as the build report does", async () => {
    const r = await sessionReport(readers({ found: { status: 'success' } }), FULL, 's1');
    expect(r.status).to.equal('passed');
  });

  it('reports a manual session as ended with origin manual, never failed or passed, keeping its reason', async () => {
    const r = await sessionReport(
      readers({ found: { status: 'failed', failureReason: 'lease expired', origin: 'manual' } }),
      FULL,
      's1',
    );
    expect(r).to.include({ status: 'ended', origin: 'manual' });
    expect(r.failure.reason).to.equal('lease expired');

    // Running is running, as the dashboard says; only an ended one is `ended`.
    const running = await sessionReport(
      readers({ found: { status: 'running', endTime: null, origin: 'manual' } }),
      FULL,
      's1',
    );
    expect(running).to.include({ status: 'running', origin: 'manual', endedAt: null });

    const test = await sessionReport(readers({ found: { status: 'failed' } }), FULL, 's1');
    expect(test).to.include({ status: 'failed', origin: 'test' });
  });

  it('asks for artifacts without the kinds the caller may not read, and returns only safe keys', async () => {
    const calls: Calls = {};
    const artifacts = [
      {
        id: 'a1',
        kind: 'SCREENSHOT',
        name: 'x.png',
        sizeBytes: 3,
        createdAt: 't',
        sha256: 'h',
        contentType: 'image/png',
        sessionId: 's1',
      },
    ];
    const r = await sessionReport(readers({ artifacts }, calls), NO_CONTROL, 's1');
    expect(calls.artifactHidden).to.deep.equal(['network_capture']);
    expect(Object.keys(r.artifacts[0]).sort()).to.deep.equal([
      'createdAt',
      'id',
      'kind',
      'name',
      'sizeBytes',
    ]);
  });

  it('has no heals when no healing reader is wired, and maps them when it is', async () => {
    expect((await sessionReport(readers(), FULL, 's1')).heals).to.deep.equal([]);
    const heals = await sessionReport(
      readers({
        healing: [
          {
            originalSelector: '#a',
            originalStrategy: 'id',
            tier: 2,
            healedSelector: '#b',
            healedStrategy: 'xpath',
            confidence: 1,
          },
        ],
      }),
      FULL,
      's1',
    );
    expect(heals.heals).to.deep.equal([
      { selector: '#a', strategy: 'id', tier: 2, healedSelector: '#b', healedStrategy: 'xpath' },
    ]);
  });

  it('cuts crash and error text at 1000 characters and carries no capabilities or URL keys', async () => {
    const r = await sessionReport(
      readers({
        timeline: [entry(1, { error: 'e'.repeat(2000), message: 'm'.repeat(2000) })],
        crashes: [
          { kind: 'crash', process: 'p', app: true, at: 0, summary: 's'.repeat(2000) },
        ] as any,
      }),
      FULL,
      's1',
    );
    expect(r.firstFailure!.error!.length).to.equal(1000);
    expect(r.firstFailure!.message!.length).to.equal(1000);
    expect(r.crashes[0].summary.length).to.equal(1000);
    const k = keys(JSON.parse(JSON.stringify(r)));
    for (const bad of ['capabilities', 'url', 'desiredCapabilities'])
      expect(k.has(bad)).to.equal(false);
  });

  const artifactRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `a${i}`,
      kind: 'screenshot',
      name: `${i}.png`,
      sizeBytes: 1,
      createdAt: 't',
    }));
  const healRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      originalSelector: `#a${i}`,
      originalStrategy: 'id',
      tier: 'Fuzzy XML',
      healedSelector: `#b${i}`,
    }));

  /** Readers that record the limit asked of them and honour it, as the real ones do. */
  function limited(artifacts: number, heals: number) {
    const asked: { artifacts?: number; heals?: number } = {};
    const r = readers();
    r.artifacts = {
      async list(_org, f) {
        asked.artifacts = f?.limit;
        return artifactRows(artifacts).slice(0, f?.limit) as any;
      },
    };
    r.healing = {
      async events(_org, o) {
        asked.heals = o.limit;
        return { events: healRows(heals).slice(0, o.limit) };
      },
    };
    return { r, asked };
  }

  it('returns at most 50 artifacts and 100 heals and says when either list was cut', async () => {
    const { r, asked } = limited(60, 150);
    const report = await sessionReport(r, FULL, 's1');
    expect(asked).to.deep.equal({ artifacts: 51, heals: 101 });
    expect(report.artifacts.length).to.equal(50);
    expect(report.artifactsTruncated).to.equal(true);
    expect(report.heals.length).to.equal(100);
    expect(report.healsTruncated).to.equal(true);
  });

  it('does not call a list of exactly the limit cut', async () => {
    const report = await sessionReport(limited(50, 100).r, FULL, 's1');
    expect(report.artifacts.length).to.equal(50);
    expect(report.artifactsTruncated).to.equal(false);
    expect(report.heals.length).to.equal(100);
    expect(report.healsTruncated).to.equal(false);
  });

  it('cuts both heal selectors at 1000 characters', async () => {
    const report = await sessionReport(
      readers({
        healing: [
          {
            originalSelector: 'a'.repeat(2000),
            originalStrategy: 'xpath',
            tier: 'LLM',
            healedSelector: 'b'.repeat(2000),
          },
        ],
      }),
      FULL,
      's1',
    );
    expect(report.heals[0].selector.length).to.equal(1000);
    expect(report.heals[0].healedSelector.length).to.equal(1000);
  });

  it("names a command's locator and failure screenshot, the locator cut", async () => {
    const report = await sessionReport(
      readers({
        timeline: [
          entry(1, {
            error: 'no such element',
            detail: 'd'.repeat(2000),
            screenshotArtifactId: 'shot-1',
          }),
          entry(2),
        ],
      }),
      FULL,
      's1',
    );
    for (const c of [report.firstFailure!, report.recent[0]]) {
      expect(c.detail).to.equal('d'.repeat(1000));
      expect(c.screenshotArtifactId).to.equal('shot-1');
    }
    expect(report.recent[1]).to.include({ detail: null, screenshotArtifactId: null });
  });
});

describe('run reports after review', () => {
  it("cuts a command's name and path and a crash's process at 1000 characters", async () => {
    const report = await sessionReport(
      readers({
        timeline: [entry(1, { name: 'n'.repeat(2000), path: 'p'.repeat(2000) })],
        crashes: [
          { kind: 'crash', process: 'q'.repeat(2000), app: true, at: 0, summary: '' },
        ] as any,
      }),
      FULL,
      's1',
    );
    expect(report.recent[0].name.length).to.equal(1000);
    expect(report.recent[0].path!.length).to.equal(1000);
    expect(report.crashes[0].process.length).to.equal(1000);
  });

  it("gives each build session's status bucket", async () => {
    const sessions = ['success', 'ended', 'error', 'timeout', 'running', 'odd'].map((st, i) =>
      summary(i, st),
    );
    const report = await buildReport(readers({ sessions }), FULL, 'b1');
    expect(report.sessions.map((s) => s.status)).to.deep.equal([
      'passed',
      'passed',
      'failed',
      'failed',
      'running',
      'other',
    ]);
  });

  it('cuts long session, device and build names at 1000 characters', async () => {
    const long = 'n'.repeat(2000);
    const session = { ...summary(0), name: long, device: { ...summary(0).device, name: long } };
    const r = await buildReport(
      readers({
        sessions: [session],
        build: { name: long, devices: [{ name: long, platform: 'android' }] },
        found: { build: long },
      }),
      FULL,
      'b1',
    );
    for (const text of [
      r.build,
      r.sessions[0].name,
      r.sessions[0].device.name,
      r.devices[0].name,
    ]) {
      expect(text).to.have.length(1000);
    }
    const one = await sessionReport(
      readers({ sessions: [session], found: { build: long } }),
      FULL,
      's0',
    );
    expect(one.build).to.have.length(1000);
  });

  it('says failure detail was cut when the build has more failures than were detailed', async () => {
    const cutByList = await buildReport(
      readers({ sessions: [summary(0)], nextBefore: 'x', build: { failed: 3 } }),
      FULL,
      'b1',
    );
    expect(cutByList.failuresTruncated).to.equal(true);
    const whole = await buildReport(readers({ sessions: [summary(0)] }), FULL, 'b1');
    expect(whole.failuresTruncated).to.equal(false);
  });
});
