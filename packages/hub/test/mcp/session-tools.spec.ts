/**
 * `xenon_execute_script` and the recording tools of `/xenon/mcp` (docs/adr/0030), against a
 * stand-in for the automation service: what is refused before anything runs, what is sent as the
 * session's own command, and how its WebDriver answers read to an agent.
 */
import { expect } from 'chai';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';
import { SESSION_OWNED_BY_ANOTHER } from '../../src/auth/sessionOwnership';
import { webdriverError, type WebDriverReply } from '../../src/automation/AutomationService';
import { XENON_SCRIPT_KINDS, xenonScript } from '../../src/automation/pluginCompat';
import {
  EXECUTE_DESCRIPTION,
  instructionsFor,
  makeMcpTools,
  ToolRefusal,
  type McpTool,
} from '../../src/mcp/tools';
import { RecordingControlError } from '../../src/recordings/RecordingControl';

const principal: Principal = { ...BOOTSTRAP_PRINCIPAL };
const caller = { principal, origin: 'http://hub.test' };

interface Call {
  principal: Principal;
  method: string;
  sessionId: string;
  rest: string;
  body?: string;
}

function toolsWith(reply?: (call: Call) => WebDriverReply) {
  const calls: Call[] = [];
  const automation = reply && {
    async command(p: Principal, method: any, sessionId: string, rest: string, body?: string) {
      const call = { principal: p, method, sessionId, rest, body };
      calls.push(call);
      return reply(call);
    },
    // Appium session `s` is the caller's Xenon session; `theirs` is a colleague's.
    activeSessions: () => [
      { appiumId: 's', udid: 'pixel', sessionId: 'xs-mine' },
      { appiumId: 'theirs', udid: 'iphone', sessionId: 'xs-theirs' },
    ],
  };
  const db = {
    sessionRequest: {
      findFirst: async ({ where }: any) =>
        where.id === 'xs-mine'
          ? { createdByType: 'bootstrap', createdById: 'bootstrap' }
          : { createdByType: 'user', createdById: 'someone-else' },
    },
  };
  const tools = makeMcpTools({
    db,
    sdkLeases: {} as any,
    tokens: {} as any,
    automation,
    bootstrapKeySet: true,
    hubVersion: 'test',
  });
  const tool = (name: string) => tools.find((t) => t.name === name) as McpTool;
  return { tools, tool, calls };
}

const ok = (value: unknown): WebDriverReply => ({ status: 200, body: JSON.stringify({ value }) });

async function refusal(run: Promise<unknown>): Promise<ToolRefusal> {
  try {
    await run;
  } catch (err) {
    expect(err).to.be.instanceOf(ToolRefusal);
    return err as ToolRefusal;
  }
  throw new Error('expected a refusal');
}

describe('MCP session tools', () => {
  describe('xenon_execute_script', () => {
    it("sends a Hub command as the session's own execute, with its one argument", async () => {
      const { tool, calls } = toolsWith(() => ok({ recorded: true }));
      const answer = await tool('xenon_execute_script').run(
        { script: 'xe:setSessionName', args: { name: 'Login' }, sessionId: 'appium-1' },
        caller,
      );
      expect(answer).to.deep.equal({ script: 'xe:setSessionName', value: { recorded: true } });
      expect(calls).to.have.length(1);
      expect(calls[0]).to.include({ method: 'POST', sessionId: 'appium-1', rest: '/execute/sync' });
      expect(calls[0].principal).to.equal(principal);
      expect(JSON.parse(calls[0].body!)).to.deep.equal({
        script: 'xe:setSessionName',
        args: [{ name: 'Login' }],
      });
    });

    it('sends no argument for a command given none, and answers null for no value', async () => {
      const { tool, calls } = toolsWith(() => ok(null));
      const answer = await tool('xenon_execute_script').run(
        { script: 'xenon: getNetworkProfile', sessionId: 's' },
        caller,
      );
      expect(answer).to.deep.equal({ script: 'xenon: getNetworkProfile', value: null });
      expect(JSON.parse(calls[0].body!).args).to.deep.equal([]);
    });

    it('sends only what /wd/hub answers itself, for every command it lists', async () => {
      const { tool, calls } = toolsWith(() => ok(null));
      for (const kind of XENON_SCRIPT_KINDS) {
        await tool('xenon_execute_script').run({ script: `xe: ${kind}`, sessionId: 's' }, caller);
      }
      expect(calls).to.have.length(XENON_SCRIPT_KINDS.length);
      // Each body is one the WebDriver path keeps for the Hub, never forwards to Appium.
      for (const call of calls) expect(xenonScript(call.body)).to.not.equal(null);
    });

    it("refuses the recording scripts on a colleague's session, even for an admin", async () => {
      const { tool, calls } = toolsWith(() => ok(null));
      for (const script of ['xe:startRecording', 'xenon: stopRecording']) {
        const refused = await refusal(
          tool('xenon_execute_script').run({ script, sessionId: 'theirs' }, caller),
        );
        expect(refused.error, script).to.equal('not_found');
      }
      // Other scripts on it are /wd/hub's to decide.
      await tool('xenon_execute_script').run({ script: 'xe:addTag', sessionId: 'theirs' }, caller);
      expect(calls.map((c) => c.sessionId)).to.deep.equal(['theirs']);
    });

    it('names every command it runs in its description, each after its prefix', () => {
      const { tool } = toolsWith(() => ok(null));
      const description = tool('xenon_execute_script').description;
      expect(description).to.equal(EXECUTE_DESCRIPTION);
      for (const kind of XENON_SCRIPT_KINDS) {
        // `status` alone, not inside `setSessionStatus`.
        expect(description, kind).to.match(new RegExp(`(?:xe|xenon):${kind}\\b`));
      }
    });

    it('refuses any other script before anything runs', async () => {
      const { tool, calls } = toolsWith(() => ok(null));
      const run = (script: string) =>
        refusal(tool('xenon_execute_script').run({ script, sessionId: 's' }, caller));
      for (const script of [
        'return 1',
        'mobile: shell',
        'document.title',
        '',
        // The appium-wait-plugin's name is /wd/hub's alias; this tool takes the prefixed names.
        'plugin: setWaitPluginProperties',
      ]) {
        const err = await run(script);
        expect(err.error).to.equal('bad_request');
        expect(err.message).to.contain('must start with');
      }
      // Under the prefix, but not a command of this lab: in a webview these would be JavaScript.
      for (const script of [
        'xe: document.title',
        'xe:flyAway',
        'xenon: smartTap(); evil()',
        'xe: step; return 1',
        'xe:',
        'xe: setWaitPluginProperties',
        'xe: setAutowaitProperties; return 1',
      ]) {
        const err = await run(script);
        expect(err.error).to.equal('bad_request');
        expect(err.message).to.contain('setSessionName');
      }
      expect(calls).to.have.length(0);
    });

    it("reads an unknown session and someone else's as not found", async () => {
      for (const reply of [
        webdriverError(404, 'invalid session id', 'No active session s'),
        webdriverError(403, 'unknown error', SESSION_OWNED_BY_ANOTHER),
      ]) {
        const { tool } = toolsWith(() => reply);
        const err = await refusal(
          tool('xenon_execute_script').run(
            { script: 'xe:debug', args: 'hi', sessionId: 's' },
            caller,
          ),
        );
        expect(err.error).to.equal('not_found');
        expect(err.message).to.equal('Session with id s not found');
      }
    });

    it("answers a command's own WebDriver error with its code and message", async () => {
      const { tool } = toolsWith(() =>
        webdriverError(400, 'invalid argument', 'xenon: step takes { name, screenshot? }'),
      );
      const err = await refusal(
        tool('xenon_execute_script').run({ script: 'xenon: step', sessionId: 's' }, caller),
      );
      expect(err.error).to.equal('invalid argument');
      expect(err.message).to.equal('xenon: step takes { name, screenshot? }');
    });

    it('is not served by a Hub without Appium sessions', () => {
      const { tools } = toolsWith();
      expect(tools.map((t) => t.name)).to.not.include('xenon_execute_script');
      expect(instructionsFor(tools)).to.not.contain('xenon_execute_script');
    });

    it('needs what a /wd/hub command needs', () => {
      const { tool, tools } = toolsWith(() => ok(null));
      expect(tool('xenon_execute_script').permission).to.equal('sessions:create');
      expect(instructionsFor(tools)).to.contain('xenon_execute_script');
    });
  });

  describe('the recording tools', () => {
    /** Tools whose recording control answers, and a lab of the given devices. */
    function recordingWith(devices: { udid: string; host: string; sessionId: string | null }[]) {
      const calls: { what: string; sessionId: string; via: string }[] = [];
      const control = {
        async start(_c: unknown, sessionId: string, via: string) {
          calls.push({ what: 'start', sessionId, via });
          if (sessionId === 'theirs') {
            throw new RecordingControlError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
          }
          return { sessionId, state: 'started' as const };
        },
        async stop(_c: unknown, sessionId: string, via: string) {
          calls.push({ what: 'stop', sessionId, via });
          return { sessionId, state: 'stopped' as const };
        },
      };
      const db = {
        $queryRawUnsafe: async () => devices,
        $queryRaw: async () => [],
        pool: { findMany: async () => [] },
        team: { findMany: async () => [] },
        // Who started each session: the caller, but for 'theirs'.
        sessionRequest: {
          findFirst: async ({ where }: any) =>
            where.id === 'theirs'
              ? { createdByType: 'user', createdById: 'someone-else' }
              : { createdByType: 'bootstrap', createdById: 'bootstrap' },
        },
      };
      const tools = makeMcpTools({
        db,
        sdkLeases: {} as any,
        tokens: {} as any,
        recording: control,
        bootstrapKeySet: true,
        hubVersion: 'test',
      });
      const tool = (name: string) => tools.find((t) => t.name === name) as McpTool;
      return { tool, calls, tools };
    }

    it("keep the plugin's arguments and answers, recording the caller's session on each phone", async () => {
      const { tool, calls } = recordingWith([
        { udid: 'pixel', host: 'mac-1', sessionId: 's-1' },
        { udid: 'iphone', host: 'mac-2', sessionId: 's-2' },
      ]);
      const start = tool('xenon_start_recording');
      const stop = tool('xenon_stop_recording');
      expect(
        start.params.safeParse({ udids: ['pixel', { udid: 'p', host: 'h' }] }).success,
      ).to.equal(true);
      expect(start.params.safeParse({ udids: [] }).success).to.equal(false);
      const started: any = await start.run(
        { udids: ['pixel', { udid: 'iphone', host: 'mac-2' }] },
        caller,
      );
      expect(started.groupId).to.equal('s-1,s-2');
      expect(started.sessions.map((s: any) => s.state)).to.deep.equal(['started', 'started']);
      const stopped: any = await stop.run({ groupId: started.groupId }, caller);
      expect(stopped.proofBundleUrl).to.equal(
        'http://hub.test/xenon/api/v1/sessions/s-1/proof-bundle',
      );
      expect(calls.map((c) => `${c.what} ${c.sessionId} ${c.via}`)).to.deep.equal([
        'start s-1 mcp',
        'start s-2 mcp',
        'stop s-1 mcp',
        'stop s-2 mcp',
      ]);
    });

    it("refuse a phone with no session, an ambiguous one, a colleague's and a made-up group", async () => {
      const { tool, calls } = recordingWith([
        { udid: 'idle', host: 'mac-1', sessionId: null },
        { udid: 'twin', host: 'mac-1', sessionId: 's-a' },
        { udid: 'twin', host: 'mac-2', sessionId: 's-b' },
        { udid: 'busy', host: 'mac-1', sessionId: 'theirs' },
      ]);
      const start = tool('xenon_start_recording');
      expect((await refusal(start.run({ udids: ['idle'] }, caller))).error).to.equal('no_session');
      expect((await refusal(start.run({ udids: ['twin'] }, caller))).error).to.equal(
        'ambiguous_phone',
      );
      expect((await refusal(start.run({ udids: ['nope'] }, caller))).error).to.equal(
        'unknown_device',
      );
      // Someone else's session reads as none.
      expect((await refusal(start.run({ udids: ['busy'] }, caller))).error).to.equal('no_session');
      const stop = tool('xenon_stop_recording');
      expect((await refusal(stop.run({ groupId: '../etc,x' }, caller))).error).to.equal(
        'bad_request',
      );
      expect(calls).to.deep.equal([]);
    });

    it("stop only the caller's own sessions, even for an admin, and stop none of a mixed group", async () => {
      const { tool, calls } = recordingWith([]);
      const stop = tool('xenon_stop_recording');
      // The caller is the bootstrap key, which acts on others' sessions on the REST route.
      expect((await refusal(stop.run({ groupId: 'theirs' }, caller))).error).to.equal('no_session');
      expect((await refusal(stop.run({ groupId: 's-1,theirs' }, caller))).error).to.equal(
        'no_session',
      );
      expect(calls).to.deep.equal([]);
      await stop.run({ groupId: 's-1' }, caller);
      expect(calls.map((c) => `${c.what} ${c.sessionId}`)).to.deep.equal(['stop s-1']);
    });

    it('are shown to who may control a device, and the instructions say how to record', () => {
      const { tool, tools } = recordingWith([]);
      expect(tool('xenon_start_recording').permission).to.equal('devices:control');
      expect(tool('xenon_stop_recording').permission).to.equal('devices:control');
      expect(instructionsFor(tools)).to.contain('"xenon:record": true');
      expect(instructionsFor(tools)).to.contain('xenon_stop_recording with the groupId');
    });

    it('answer unsupported on a Hub without on-demand recording', async () => {
      const { tool } = toolsWith(() => ok(null));
      const started = await refusal(
        tool('xenon_start_recording').run({ udids: ['pixel'] }, caller),
      );
      expect(started.error).to.equal('unsupported');
    });
  });

  describe('xenon_lab_info', () => {
    it("reports self-healing as the Hub's default, off when it is not wired", async () => {
      const info = (selfHealingDefault?: boolean) =>
        makeMcpTools({
          db: null,
          sdkLeases: {} as any,
          tokens: {} as any,
          bootstrapKeySet: true,
          hubVersion: 'test',
          selfHealingDefault,
        })
          .find((t) => t.name === 'xenon_lab_info')!
          .run({}, caller) as Promise<any>;
      expect((await info(true)).features.selfHealing).to.equal(true);
      expect((await info(false)).features.selfHealing).to.equal(false);
      expect((await info()).features.selfHealing).to.equal(false);
    });
  });
});
