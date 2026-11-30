/**
 * The likely cause from Claude (docs/adr/0036) against a local fake of the Messages API: what is
 * sent (redacted, no bodies), what is stored, a decline, the breaker, and that nothing is on
 * without an explicit provider. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { FailureDiagnosis, redact } from '../../src/failures/FailureDiagnosis';
import { fixedAi } from '../../src/ai/AiSettingsService';
import {
  DEFAULT_ANTHROPIC_MODEL as DEFAULT_AI_MODEL,
  type AiProviderName,
} from '../../src/ai/providers';
import { FailureAnalysis } from '../../src/failures/FailureAnalysis';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = 'org_default';

describe('failure diagnosis redaction and opt-in', () => {
  it('masks secrets, emails, phone and card numbers before anything leaves the Hub', () => {
    const out = redact(
      'login a@b.com password=hunter2 token: abc123def Bearer abcdefghijkl ' +
        'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl +44 7700 900123 4111 1111 1111 1111 xk_live.abcdefghijk',
    );
    for (const leaked of [
      'a@b.com',
      'hunter2',
      'abc123def',
      'abcdefghijkl',
      'eyJhbGciOi',
      '7700 900123',
      '4111 1111',
      'xk_live',
    ]) {
      expect(out, leaked).to.not.contain(leaked);
    }
    // A number that is no card stays.
    expect(redact('order 1234567890123')).to.contain('1234567890123');
  });
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'failure diagnosis (real Postgres, fake provider)',
  function () {
    this.timeout(30_000);

    let testDb: TestDb;
    let db: any;
    let provider: http.Server;
    let baseURL: string;
    const received: any[] = [];
    let answer: (body: any) => { status: number; json: any } = () => ({ status: 200, json: {} });
    const audited: any[] = [];

    before(async () => {
      testDb = createTestDb('failure_diagnosis_test');
      db = testDb.db;
      provider = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw || '{}');
          received.push({ path: req.url, headers: req.headers, body });
          const out = answer(body);
          res.writeHead(out.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(out.json));
        });
      });
      await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
      baseURL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    });

    after(async () => {
      await new Promise((r) => provider.close(r));
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      received.length = 0;
      audited.length = 0;
      await db.sessionCommand.deleteMany();
      await db.session.deleteMany();
    });

    const message = (text: string, stop = 'end_turn') => ({
      status: 200,
      json: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: DEFAULT_AI_MODEL,
        content: [{ type: 'text', text }],
        stop_reason: stop,
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    });

    async function failedSession(reason: string) {
      const id = randomUUID();
      await db.session.create({
        data: {
          id,
          organizationId: ORG,
          status: 'failed',
          failureReason: reason,
          devicePlatform: 'android',
          deviceUdid: 'pixel',
          deviceName: 'Pixel',
          desiredCapabilities: '{}',
          sessionCapabilities: '{}',
          nodeId: 'n1',
          hasLiveVideo: false,
          deviceVersion: '14',
          startTime: new Date(),
          endTime: new Date(),
        },
      });
      await db.sessionCommand.create({
        data: {
          id: randomUUID(),
          organizationId: ORG,
          sessionId: id,
          seq: 0,
          kind: 'command',
          method: 'POST',
          path: '/element',
          name: 'find element',
          detail: 'id com.acme:id/pay',
          status: 404,
          error: 'no such element',
          message: 'not found for user a@b.com',
          startedAt: new Date(),
          durationMs: 5,
        },
      });
      return id;
    }

    const diagnosis = (
      target: { provider: AiProviderName; model: string; base?: string } = {
        provider: 'anthropic',
        model: DEFAULT_AI_MODEL,
      },
    ) =>
      new FailureDiagnosis({
        db,
        ai: fixedAi({
          target: {
            provider: target.provider,
            apiKey: 'test-key',
            model: target.model,
            baseUrl: `${baseURL}${target.base ?? ''}`,
            allowPrivate: true,
          },
          source: 'environment',
          diagnosis: true,
          sendScreenshots: false,
          sendPageSource: false,
        }),
        audit: { record: async (e: any) => void audited.push(e) },
      });

    it('sends the redacted reason and commands, and stores the answer as the likely cause', async () => {
      answer = () => message('Root cause: the locator is wrong. Suggested fix: use the new id.');
      const id = await failedSession('An element could not be located on the page');
      const analysis = new FailureAnalysis({ db, diagnoser: diagnosis() });
      expect(await analysis.analyse(id)).to.equal('ELEMENT_NOT_FOUND');

      expect(received).to.have.length(1);
      const { body, headers, path } = received[0];
      expect(path).to.contain('/v1/messages');
      // The 1.x SDK sends the key as a bearer token.
      expect(headers.authorization).to.equal('Bearer test-key');
      expect(headers['anthropic-beta']).to.contain('server-side-fallback-2026-07-01');
      expect(body).to.deep.include({ model: DEFAULT_AI_MODEL, fallbacks: 'default' });
      expect(body.output_config).to.deep.equal({ effort: 'low' });
      const sent = JSON.stringify(body.messages);
      expect(sent).to.contain('ELEMENT_NOT_FOUND');
      expect(sent).to.contain('find element');
      expect(sent).to.not.contain('a@b.com');

      const row = await db.session.findUnique({ where: { id } });
      expect(row.aiAnalysis).to.contain('Root cause:');
      expect(audited.map((e) => [e.action, e.outcome])).to.deep.equal([
        ['session.ai_diagnosis', 'success'],
      ]);
    });

    it('asks an OpenAI-compatible server the same redacted question, and stores its answer', async () => {
      answer = () => ({
        status: 200,
        json: {
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'Root cause: the id changed.' },
            },
          ],
        },
      });
      const id = await failedSession('An element could not be located on the page');
      const analysis = new FailureAnalysis({
        db,
        diagnoser: diagnosis({ provider: 'openai', model: 'local-model', base: '/v1' }),
      });
      expect(await analysis.analyse(id)).to.equal('ELEMENT_NOT_FOUND');

      expect(received).to.have.length(1);
      const { body, headers, path } = received[0];
      expect(path).to.equal('/v1/chat/completions');
      expect(headers.authorization).to.equal('Bearer test-key');
      // Not api.openai.com: the field most compatible servers know.
      expect(body).to.deep.include({ model: 'local-model' });
      expect(body).to.have.property('max_tokens');
      expect(body.messages.map((m: any) => m.role)).to.deep.equal(['system', 'user']);
      const sent = JSON.stringify(body.messages);
      expect(sent).to.contain('ELEMENT_NOT_FOUND');
      expect(sent).to.contain('find element');
      expect(sent).to.not.contain('a@b.com');

      const row = await db.session.findUnique({ where: { id } });
      expect(row.aiAnalysis).to.equal('Root cause: the id changed.');
      expect(audited.map((e) => [e.action, e.outcome])).to.deep.equal([
        ['session.ai_diagnosis', 'success'],
      ]);
    });

    it('keeps nothing from a declined request, and pauses after repeated errors', async () => {
      answer = () => message('', 'refusal');
      const declined = await failedSession('boom');
      const d = diagnosis();
      await d.diagnose(declined, ORG);
      expect((await db.session.findUnique({ where: { id: declined } })).aiAnalysis).to.equal(null);
      expect(audited.at(-1)).to.deep.include({ outcome: 'failure', reason: 'declined' });

      answer = () => ({
        status: 400,
        json: { type: 'error', error: { type: 'invalid_request_error', message: 'x' } },
      });
      for (let i = 0; i < 5; i++) await d.diagnose(declined, ORG);
      const calls = received.length;
      await d.diagnose(declined, ORG);
      expect(received.length, 'nothing sent while paused').to.equal(calls);
    });
  },
);
