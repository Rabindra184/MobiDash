/**
 * `xenon_execute_script` and the recording tools on the real Hub (docs/adr/0030): an agent's MCP
 * calls against an Appium session a fake Node runs. Skipped unless XENON_TEST_DATABASE_URL is set
 * (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DeviceState } from '@xenon-device-management/core';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER_ORG = 'org_mcp_other';
const ANDROID = { capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)(
  'MCP session tools on the Hub (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let node: FakeNode;
    /** The engineer whose session the tools act on, a colleague, a viewer and an outsider. */
    let owner: string;
    let colleague: string;
    let admin: string;
    let viewer: string;
    let outsider: string;
    let appiumId: string;
    let sessionId: string;

    const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = (result: any) => JSON.parse(result.content[0].text);

    async function keyOf(orgId: string, name: string, role: string): Promise<string> {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name, role, createdBy: 'test' },
      });
      const created = await new ApiKeyService(db).create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `${name}-key`,
        scopes: 'all',
      });
      return created.key;
    }

    async function mcp(key: string) {
      const client = new Client({ name: 'mcp-session-tools-test', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base()}/xenon/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${key}` } },
        }),
      );
      return client;
    }

    /** One tool call as `key`: its answer, and whether it was a tool error. */
    async function call(key: string, name: string, args: Record<string, unknown>) {
      const client = await mcp(key);
      try {
        const result: any = await client.callTool({ name, arguments: args });
        return { isError: result.isError === true, body: json(result) };
      } finally {
        await client.close();
      }
    }
    const execute = (key: string, script: string, args?: unknown, id = appiumId) =>
      call(key, 'xenon_execute_script', {
        script,
        sessionId: id,
        ...(args !== undefined && { args }),
      });

    const timelineOf = async () =>
      (
        await request(server)
          .get(`/xenon/api/v1/sessions/${sessionId}/commands`)
          .set('Authorization', `Bearer ${owner}`)
          .expect(200)
      ).body.items as any[];
    const forwarded = () => node.tunnelRequests.map((r) => `${r.method} ${r.path}`);

    before(async () => {
      testDb = createTestDb('mcp_session_tools_test');
      db = testDb.db;
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll',
        apiKey: 'bootstrap-mcp-session-tools',
        allowedOrigins: [],
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      node = new FakeNode(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`);
      await node.connect({ name: 'linux-1', enrollmentToken: 'enroll' });
      node.inventory([{ udid: 'pixel', platform: 'android' }]);
      for (let i = 0; i < 100 && (await db.device.count()) === 0; i++) await sleep(25);

      await db.organization.create({ data: { id: OTHER_ORG, name: 'Other', slug: 'mcp-other' } });
      owner = await keyOf(ORG, 'agent', 'engineer');
      colleague = await keyOf(ORG, 'colleague', 'engineer');
      admin = await keyOf(ORG, 'lead', 'org_admin');
      viewer = await keyOf(ORG, 'watcher', 'viewer');
      outsider = await keyOf(OTHER_ORG, 'outsider', 'engineer');

      const created = await request(server)
        .post('/wd/hub/session')
        .set('Authorization', `Bearer ${owner}`)
        .send(ANDROID)
        .expect(200);
      appiumId = created.body.value.sessionId;
      sessionId = created.headers['x-xenon-session-id'];
    });

    after(async () => {
      await node?.crash();
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    it('lists the tools for who may run sessions, not for a viewer', async () => {
      const names = async (key: string) => {
        const client = await mcp(key);
        try {
          return (await client.listTools()).tools.map((t) => t.name);
        } finally {
          await client.close();
        }
      };
      const mine = ['xenon_execute_script', 'xenon_start_recording', 'xenon_stop_recording'];
      expect(await names(owner)).to.include.members(mine);
      const seen = await names(viewer);
      for (const name of mine) expect(seen).to.not.include(name);
      // Not listed and not callable: the SDK answers an unknown tool, nothing runs.
      const client = await mcp(viewer);
      try {
        const result: any = await client
          .callTool({
            name: 'xenon_execute_script',
            arguments: { script: 'xe:debug', args: 'hi', sessionId: appiumId },
          })
          .catch((err: Error) => ({ isError: true, thrown: err.message }));
        expect(result.isError).to.equal(true);
      } finally {
        await client.close();
      }
      expect((await timelineOf()).filter((c) => c.kind === 'note')).to.have.length(0);
    });

    it("runs the Hub's own commands on the caller's session, as /wd/hub does", async () => {
      const named = await execute(owner, 'xe:setSessionName', { name: 'Checkout by agent' });
      expect(named).to.deep.equal({
        isError: false,
        body: { script: 'xe:setSessionName', value: { recorded: true } },
      });
      expect((await execute(owner, 'xenon: addTag', 'agent')).body.value).to.deep.equal({
        recorded: true,
      });
      expect((await execute(owner, 'xe: debug', 'Reached the cart')).body.value).to.deep.equal({
        recorded: true,
      });
      const step = await execute(owner, 'xenon: step', { name: 'Open the cart' });
      expect(step.isError).to.equal(false);
      expect(step.body.value.commandId).to.be.a('string');
      const bookmark = await execute(owner, 'xenon:bookmark', { label: 'Cart', note: 'empty' });
      expect(bookmark.body.value).to.include({ recorded: true });
      expect((await execute(owner, 'xe:getNetworkProfile')).body.value).to.include({
        profile: 'Normal',
      });
      // A command that saves nothing says why, as over /wd/hub: an answer, not a tool error.
      const unsaved = await execute(owner, 'xe:setSessionStatus', { status: 'maybe' });
      expect(unsaved.isError).to.equal(false);
      expect(unsaved.body.value).to.include({ recorded: false });
      // The stricter ones refuse with their own WebDriver error.
      const bad = await execute(owner, 'xenon: status', { status: 'maybe' });
      expect(bad).to.deep.include({ isError: true });
      expect(bad.body.error).to.equal('invalid argument');
      // A capture command on a session that captures nothing.
      const mocks = await execute(owner, 'xe:getMocks');
      expect(mocks.isError).to.equal(true);
      expect(mocks.body.error).to.equal('invalid argument');
      const verdict = await execute(owner, 'xenon: status', {
        status: 'failed',
        reason: 'The cart stayed empty',
      });
      expect(verdict).to.deep.equal({
        isError: false,
        body: { script: 'xenon: status', value: null },
      });

      // Answered by the Hub: the phone saw the session's start and nothing since.
      expect(forwarded()).to.deep.equal(['POST /session']);
      const row = await db.session.findFirst({ where: { id: sessionId } });
      expect(row).to.include({ name: 'Checkout by agent' });
      expect(JSON.parse(row.tags)).to.deep.equal(['agent']);
      const items = await timelineOf();
      expect(items.map((c) => [c.kind, c.name])).to.deep.include.members([
        ['note', 'debug'],
        ['step', 'Open the cart'],
        ['step', 'bookmark: Cart'],
        ['status', 'failed'],
      ]);
      const bookmarks = await db.recordingBookmark.findMany({ where: { sessionId } });
      expect(bookmarks.map((b: any) => [b.label, b.source])).to.deep.equal([['Cart', 'test']]);
    });

    it('never sends a script to the phone', async () => {
      const before = (await timelineOf()).length;
      for (const script of ['return document.title', 'mobile: shell']) {
        const refused = await execute(owner, script, { command: 'id' });
        expect(refused.isError).to.equal(true);
        expect(refused.body.error).to.equal('bad_request');
      }
      // Under the prefix but not a command of this lab.
      for (const script of ['xe: document.title', 'xe:flyAway', 'xenon: omniClick; x']) {
        const refused = await execute(owner, script, { text: 'Pay' });
        expect(refused.isError).to.equal(true);
        expect(refused.body.error).to.equal('bad_request');
        expect(refused.body.message).to.contain('setSessionName');
      }
      expect(forwarded()).to.deep.equal(['POST /session']);
      expect((await timelineOf()).length).to.equal(before);
    });

    it("answers another organisation's session, a colleague's and an unknown one alike", async () => {
      const unknown = await execute(owner, 'xe:setSessionName', 'x', 'no-such-session');
      expect(unknown).to.deep.equal({
        isError: true,
        body: { error: 'not_found', message: 'Session with id no-such-session not found' },
      });
      const expected = {
        isError: true,
        body: { error: 'not_found', message: `Session with id ${appiumId} not found` },
      };
      expect(await execute(outsider, 'xe:setSessionName', 'Taken over')).to.deep.equal(expected);
      expect(await execute(colleague, 'xe:setSessionName', 'Taken over')).to.deep.equal(expected);
      expect(await execute(outsider, 'xe:addTag', 'theirs')).to.deep.equal(expected);
      const row = await db.session.findFirst({ where: { id: sessionId } });
      expect(row.name).to.equal('Checkout by agent');
      expect(JSON.parse(row.tags)).to.deep.equal(['agent']);
      // The session still runs for its owner.
      expect((await db.device.findFirst({ where: { udid: 'pixel' } })).lifecycleState).to.equal(
        DeviceState.LEASED,
      );
      expect((await execute(owner, 'xe:debug', 'still mine')).isError).to.equal(false);
    });

    it("lets an organisation admin act on a colleague's session, as on /wd/hub", async () => {
      const tagged = await execute(admin, 'xe:addTag', 'reviewed');
      expect(tagged.body).to.deep.equal({ script: 'xe:addTag', value: { recorded: true } });
      const row = await db.session.findFirst({ where: { id: sessionId } });
      expect(JSON.parse(row.tags)).to.deep.equal(['agent', 'reviewed']);
    });

    it("records the caller's own session only, and says why it cannot here", async () => {
      // This Hub has no artifact storage, so nothing can be recorded (docs/adr/0048): the
      // caller learns that, and the Node is never asked.
      const commands = node.commands.length;
      const started = await call(owner, 'xenon_start_recording', { udids: ['pixel'] });
      expect(started.isError).to.equal(true);
      expect(started.body.error).to.equal('storage_not_configured');
      // A colleague's session reads as none; another organisation does not see the phone.
      expect(
        (await call(colleague, 'xenon_start_recording', { udids: ['pixel'] })).body.error,
      ).to.equal('no_session');
      expect(
        (await call(outsider, 'xenon_start_recording', { udids: ['pixel'] })).body.error,
      ).to.equal('unknown_device');
      // An admin, who may act on the session through the REST route and /wd/hub, cannot start
      // or stop its recording here, by the tools or by script.
      expect(
        (await call(admin, 'xenon_stop_recording', { groupId: sessionId })).body.error,
      ).to.equal('no_session');
      for (const script of ['xe:startRecording', 'xe:stopRecording']) {
        expect((await execute(admin, script)).body.error, script).to.equal('not_found');
      }
      // The owner's own script reaches the recording, which says why it cannot here.
      const own = await execute(owner, 'xe:startRecording');
      expect(own.isError).to.equal(true);
      expect(own.body.error).to.not.equal('not_found');
      // A stop on a session whose Node cannot stop mid-session says so.
      const stopped = await call(owner, 'xenon_stop_recording', { groupId: sessionId });
      expect(stopped.isError).to.equal(true);
      expect(stopped.body.error).to.equal('unsupported');
      expect(node.commands.length).to.equal(commands);
      expect(await db.artifact.count()).to.equal(0);
      const audited = await db.auditEvent.findMany({
        where: { action: 'session.recording_start' },
      });
      // The owner's tool and script starts; nothing for the refused admin and colleague.
      expect(audited.map((a: any) => a.outcome)).to.deep.equal(['failure', 'failure']);
    });

    it('keeps the verdict an agent set when the session ends, and then knows it no more', async () => {
      await request(server)
        .delete(`/wd/hub/session/${appiumId}`)
        .set('Authorization', `Bearer ${owner}`)
        .expect(200);
      const row = await db.session.findFirst({ where: { id: sessionId } });
      expect(row).to.include({ status: 'failed', failureReason: 'The cart stayed empty' });
      const gone = await execute(owner, 'xe:debug', 'after the end');
      expect(gone.body).to.deep.equal({
        error: 'not_found',
        message: `Session with id ${appiumId} not found`,
      });
    });
  },
);
