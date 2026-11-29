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
  };
  const tools = makeMcpTools({
    db: null,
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
      for (const script of ['return 1', 'mobile: shell', 'document.title', '']) {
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
    it("keep the plugin's arguments and refuse: this lab records sessions, not phones on demand", async () => {
      const { tool, calls } = toolsWith(() => ok(null));
      const start = tool('xenon_start_recording');
      const stop = tool('xenon_stop_recording');
      expect(
        start.params.safeParse({ udids: ['pixel', { udid: 'p', host: 'h' }] }).success,
      ).to.equal(true);
      expect(start.params.safeParse({ udids: [] }).success).to.equal(false);
      expect(stop.params.safeParse({ groupId: 'g' }).success).to.equal(true);

      const started = await refusal(start.run({ udids: ['pixel'] }, caller));
      expect(started.error).to.equal('unsupported');
      expect(started.message).to.contain('"xenon:record": true');
      const stopped = await refusal(stop.run({ groupId: 'g' }, caller));
      expect(stopped.error).to.equal('unsupported');
      expect(stopped.message).to.contain('proof-bundle');
      expect(calls).to.have.length(0);
    });

    it('are shown to who may start a session, and the instructions say how to record', () => {
      const { tool, tools } = toolsWith();
      expect(tool('xenon_start_recording').permission).to.equal('sessions:create');
      expect(tool('xenon_stop_recording').permission).to.equal('sessions:create');
      expect(instructionsFor(tools)).to.contain('"xenon:record": true');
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
