/**
 * `xenon_list_apps` of `/xenon/mcp` (docs/adr/0030, docs/adr/0060), against a stand-in for the app
 * library: an agent finds the build to test and the `xenon://` reference that names it in its
 * session's capabilities, read as the caller, newest first.
 */
import { expect } from 'chai';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import type { AppView } from '../../src/apps/AppLibraryService';
import { instructionsFor, makeMcpTools, ToolRefusal, type McpTool } from '../../src/mcp/tools';

const principal: Principal = { ...BOOTSTRAP_PRINCIPAL };
const caller = { principal, origin: 'http://hub.test' };

function app(over: Partial<AppView> = {}): AppView {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'android',
    packageId: 'com.example.shop',
    version: '2.4.0',
    buildNumber: '240',
    name: 'shop-release.apk',
    sizeBytes: 12_345_678,
    sha256: 'a'.repeat(64),
    artifactId: 'art-1',
    signing: { platform: 'android', schemes: ['v2'] },
    buildTarget: 'device',
    createdBy: { type: 'user', id: 'u1' },
    createdAt: '2026-12-10T09:00:00.000Z',
    teamId: null,
    ...over,
  };
}

interface ListCall {
  orgId: string;
  filter: { platform?: string; packageId?: string; limit?: number };
  viewer?: Principal;
}

function toolsWith(rows: AppView[] | null) {
  const calls: ListCall[] = [];
  const apps = rows && {
    async list(orgId: string, filter: ListCall['filter'] = {}, viewer?: Principal) {
      calls.push({ orgId, filter, viewer });
      return rows
        .filter((r) => !filter.platform || r.platform === filter.platform)
        .filter((r) => !filter.packageId || r.packageId === filter.packageId)
        .slice(0, filter.limit ?? 50);
    },
  };
  const tools = makeMcpTools({
    db: null,
    sdkLeases: {} as any,
    tokens: {} as any,
    apps,
    bootstrapKeySet: true,
    hubVersion: 'test',
  });
  const tool = tools.find((t) => t.name === 'xenon_list_apps') as McpTool | undefined;
  return { tools, tool, calls };
}

describe('MCP xenon_list_apps', () => {
  it('answers each build with the xenon:// reference a session names it by', async () => {
    const { tool } = toolsWith([app()]);
    const answer: any = await tool!.run({}, caller);
    expect(answer.truncated).to.equal(false);
    expect(answer.apps).to.deep.equal([
      {
        appId: '11111111-1111-4111-8111-111111111111',
        app: 'xenon://11111111-1111-4111-8111-111111111111',
        name: 'shop-release.apk',
        platform: 'android',
        packageId: 'com.example.shop',
        version: '2.4.0',
        buildNumber: '240',
        buildTarget: 'device',
        uploadedAt: '2026-12-10T09:00:00.000Z',
        teamId: null,
      },
    ]);
  });

  it('never answers what only the dashboard needs: checksum, artifact, uploader', async () => {
    const { tool } = toolsWith([app()]);
    const [entry] = ((await tool!.run({}, caller)) as any).apps;
    for (const field of ['sha256', 'artifactId', 'createdBy', 'signing', 'sizeBytes']) {
      expect(entry).to.not.have.property(field);
    }
  });

  it("reads the library as the caller, so a team's builds stay with the team", async () => {
    const { tool, calls } = toolsWith([app()]);
    await tool!.run({}, caller);
    expect(calls).to.have.length(1);
    expect(calls[0].orgId).to.equal(principal.orgId);
    expect(calls[0].viewer).to.equal(principal);
  });

  it('passes platform and package on to the library, and asks one more than it shows', async () => {
    const { tool, calls } = toolsWith([app()]);
    await tool!.run({ platform: 'ios', packageId: 'com.example.shop', limit: 5 }, caller);
    expect(calls[0].filter).to.deep.equal({
      platform: 'ios',
      packageId: 'com.example.shop',
      limit: 6,
    });
  });

  it('shows 20 when no limit is given and says when there are more', async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      app({ id: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111` }),
    );
    const { tool, calls } = toolsWith(many);
    const answer: any = await tool!.run({}, caller);
    expect(calls[0].filter.limit).to.equal(21);
    expect(answer.apps).to.have.length(20);
    expect(answer.truncated).to.equal(true);
  });

  it("says when an iPhone build's profile has expired, since no phone will install it", async () => {
    const profile = (expiresAt: string) => ({
      platform: 'ios' as const,
      profile: {
        name: 'Shop Dev',
        uuid: 'p-1',
        teamId: 'TEAM',
        kind: 'development' as const,
        expiresAt,
        devices: ['00008150-AAA'],
      },
    });
    const { tool } = toolsWith([
      app({ id: 'live', platform: 'ios', signing: profile('2999-01-01T00:00:00.000Z') }),
      app({ id: 'old', platform: 'ios', signing: profile('2020-01-01T00:00:00.000Z') }),
    ]);
    const answer: any = await tool!.run({}, caller);
    expect(answer.apps[0].profile).to.deep.equal({
      kind: 'development',
      expiresAt: '2999-01-01T00:00:00.000Z',
      expired: false,
      anyDevice: false,
    });
    expect(answer.apps[1].profile.expired).to.equal(true);
  });

  it('says whether an iPhone build installs on any phone, never naming the phones', async () => {
    const signing = (devices: string[] | 'all', expiresAt = '2999-01-01T00:00:00.000Z') => ({
      platform: 'ios' as const,
      profile: {
        name: null,
        uuid: null,
        teamId: null,
        kind: 'enterprise' as const,
        expiresAt,
        devices,
      },
    });
    const { tool } = toolsWith([
      app({ id: 'all', platform: 'ios', signing: signing('all') }),
      app({ id: 'odd', platform: 'ios', signing: signing(['00008150-AAA'], 'soon') }),
    ]);
    const [all, odd] = ((await tool!.run({}, caller)) as any).apps;
    expect(all.profile.anyDevice).to.equal(true);
    expect(odd.profile.anyDevice).to.equal(false);
    expect(JSON.stringify(odd)).to.not.contain('00008150-AAA');
    // An expiry that does not read as a time is unknown, not live.
    expect(odd.profile.expired).to.equal(null);
  });

  it('names a simulator build, which installs only on an iOS simulator', async () => {
    const { tool } = toolsWith([
      app({
        platform: 'ios',
        buildTarget: 'simulator',
        signing: { platform: 'ios', target: 'simulator', codeSigned: false },
      }),
    ]);
    const [entry] = ((await tool!.run({}, caller)) as any).apps;
    expect(entry.buildTarget).to.equal('simulator');
    expect(entry).to.not.have.property('profile');
  });

  it('refuses a limit outside 1 to 50 before reading anything', async () => {
    const { tool } = toolsWith([app()]);
    for (const limit of [0, 51, 1.5]) {
      expect(tool!.params.safeParse({ limit }).success, String(limit)).to.equal(false);
    }
    expect(tool!.params.safeParse({ platform: 'windows' }).success).to.equal(false);
  });

  it('needs artifacts:read, as the library and the session that installs a build do', () => {
    const { tool } = toolsWith([]);
    expect(tool!.permission).to.equal('artifacts:read');
    expect(tool!.annotations).to.deep.equal({ readOnlyHint: true, destructiveHint: false });
  });

  it('is not served, nor named in the instructions, on a Hub without an app library', () => {
    const { tools, tool } = toolsWith(null);
    expect(tool).to.equal(undefined);
    expect(instructionsFor(tools)).to.not.contain('xenon_list_apps');
  });

  it('is named in the instructions, with how a session installs the build', () => {
    const { tools } = toolsWith([]);
    const text = instructionsFor(tools);
    expect(text).to.contain('xenon_list_apps');
    expect(text).to.contain('"appium:app": "xenon://<appId>"');
    expect(text).to.contain('Name it to xenon_session_capabilities');
  });

  it('tells an agent in the capabilities tool how to name a library build', () => {
    const { tools } = toolsWith([]);
    const caps = tools.find((t) => t.name === 'xenon_session_capabilities')!;
    expect(caps.description).to.contain('xenon://');
    expect(caps.description).to.contain('xenon_list_apps');
  });

  it('answers a library refusal as a tool error', async () => {
    const tools = makeMcpTools({
      db: null,
      sdkLeases: {} as any,
      tokens: {} as any,
      apps: {
        list: async () => {
          const { AppLibraryError } = await import('../../src/apps/AppLibraryService');
          throw new AppLibraryError(503, 'storage_unavailable', 'artifact storage is down');
        },
      },
      bootstrapKeySet: true,
      hubVersion: 'test',
    });
    const tool = tools.find((t) => t.name === 'xenon_list_apps')!;
    try {
      await tool.run({}, caller);
      throw new Error('expected a refusal');
    } catch (err) {
      expect(err).to.be.instanceOf(ToolRefusal);
      expect((err as ToolRefusal).error).to.equal('storage_unavailable');
    }
  });
});
