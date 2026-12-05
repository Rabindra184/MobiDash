/**
 * `xenon_build_report` and `xenon_session_report` as tools of `/xenon/mcp`: when they are served,
 * what permission each asks, what the instructions say about them, and how they read a session.
 * The reports themselves are `run-reports.spec.ts`.
 */
import { expect } from 'chai';
import { BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';
import { sessionFinder, type ReportReaders } from '../../src/mcp/runReports';
import { instructionsFor, makeMcpTools, ToolRefusal, type McpTool } from '../../src/mcp/tools';

const caller = { principal: { ...BOOTSTRAP_PRINCIPAL }, origin: 'http://hub.test' };
const NAMES = ['xenon_build_report', 'xenon_session_report'];

/** A lab with no build and no session: every report is a refusal. */
const empty = {
  runs: { build: async () => null },
  visibility: { runScope: async () => null, sessionHidden: async () => false },
  sessions: { find: async () => null },
} as unknown as ReportReaders;

function tools(reports?: ReportReaders | null): McpTool[] {
  return makeMcpTools({
    db: null,
    sdkLeases: {} as any,
    tokens: {} as any,
    reports,
    bootstrapKeySet: true,
    hubVersion: 'test',
  });
}

const named = (list: McpTool[], name: string) => list.find((t) => t.name === name) as McpTool;

describe('MCP report tools', () => {
  it('serves both, read only, to who may read run results', () => {
    // No healing is wired here: the reports do not depend on it.
    const list = tools(empty);

    expect(named(list, 'xenon_build_report').permission).to.equal('artifacts:read');
    expect(named(list, 'xenon_session_report').permission).to.equal('artifacts:read');
    for (const name of NAMES) {
      expect(named(list, name).annotations).to.deep.equal({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
  });

  it('serves neither without the readers', () => {
    for (const reports of [undefined, null]) {
      const names = tools(reports).map((t) => t.name);
      for (const name of NAMES) expect(names).to.not.include(name);
      expect(instructionsFor(tools(reports))).to.not.include('XENON_BUILD');
    }
  });

  it('takes a build name of 1 to 1,000 characters', () => {
    const { params } = named(tools(empty), 'xenon_build_report');

    expect(params.safeParse({ build: 'x'.repeat(1000) }).success).to.equal(true);
    expect(params.safeParse({ build: '' }).success).to.equal(false);
    expect(params.safeParse({ build: 'x'.repeat(1001) }).success).to.equal(false);
  });

  it('refuses an unknown build and an unknown session as not found', async () => {
    const list = tools(empty);
    for (const [name, args] of [
      ['xenon_build_report', { build: 'nightly-7' }],
      ['xenon_session_report', { sessionId: 'nope' }],
    ] as const) {
      const err = await named(list, name)
        .run(args, caller)
        .then(
          () => null,
          (e) => e,
        );
      expect(err, name).to.be.instanceOf(ToolRefusal);
      expect((err as ToolRefusal).error).to.equal('not_found');
    }
  });

  it('tells an agent how to run a suite and read how it went', () => {
    const text = instructionsFor(tools(empty));

    expect(text).to.include('XENON_BUILD=<name>');
    expect(text).to.include('xenon:build');
    expect(text).to.include('xenon_build_report');
    expect(text).to.include('`complete` is false');
    expect(text).to.include('xenon_session_report');
  });

  it('gives the suite flow its own paragraph, not a step after releasing the lease', () => {
    const lines = instructionsFor(tools(empty)).split('\n');
    const suite = lines.find((line) => line.includes('XENON_BUILD=<name>')) as string;

    expect(suite.startsWith('To run a suite:')).to.equal(true);
    expect(suite).to.match(/category or likely cause can still be null after `complete` is true/);
    // A caller without the session report sees these fields too, in the build report.
    const withoutSession = tools(empty).filter((t) => t.name !== 'xenon_session_report');
    expect(instructionsFor(withoutSession)).to.include('can still be null');
  });

  it('warns an agent what a report does not say', () => {
    const list = tools(empty);
    const text = instructionsFor(list);
    const build = named(list, 'xenon_build_report').description;
    const session = named(list, 'xenon_session_report').description;

    for (const t of [text, build]) {
      expect(t).to.match(/never got a device[^.]*is not counted/);
      expect(t).to.include("test runner's own result");
    }
    expect(text).to.match(/only given when the organisation has an AI provider/);
    expect(text).to.include('may stay null');
    expect(text).to.include('the likely cause when there is one');
    expect(session).to.match(/firstFailure[^.]*expected miss/);
    expect(session).to.include('check recent and failure too');
  });

  it('does not name the session report to a caller who is not served it', () => {
    const text = instructionsFor(tools(empty).filter((t) => t.name !== 'xenon_session_report'));

    expect(text).to.include('xenon_build_report');
    expect(text).to.not.include('xenon_session_report');
  });

  it("reads a session within the caller's organisation, with its build's name", async () => {
    const asked: any[] = [];
    const row = {
      status: 'failed',
      failureReason: 'boom',
      failureCategory: 'APP_CRASH',
      aiAnalysis: 'it crashed',
      startTime: new Date('2026-12-05T10:00:00Z'),
      endTime: null,
      origin: 'test',
    };
    const db = {
      session: {
        findFirst: async (query: any) => {
          asked.push(query);
          return query.where.id === 's1' ? { ...row, build: { name: 'nightly-7' } } : null;
        },
      },
    };
    const finder = sessionFinder(db);

    expect(await finder.find('org_a', 's1')).to.deep.equal({ ...row, build: 'nightly-7' });
    expect(await finder.find('org_a', 'other')).to.equal(null);
    expect(asked[0].where).to.deep.equal({ id: 's1', organizationId: 'org_a' });
    expect(asked[0].select).to.have.all.keys(
      'status',
      'failureReason',
      'failureCategory',
      'aiAnalysis',
      'startTime',
      'endTime',
      'build',
      'origin',
    );
  });
});
