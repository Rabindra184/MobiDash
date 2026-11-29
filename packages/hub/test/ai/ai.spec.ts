import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  AiSettingsError,
  AiSettingsService,
  aiFromEnv,
  SETTINGS_UNREADABLE,
  type ResolvedAi,
} from '../../src/ai/AiSettingsService';
import { AiProviderError, complete, type AiTarget } from '../../src/ai/providers';
import { secretsFromEnv } from '../../src/ai/secrets';
import type { Principal } from '../../src/auth/principal';

const SECRET = 'a'.repeat(32);
const ORG = 'org_a';
const admin = (orgId = ORG): Principal => ({
  orgId,
  actor: { type: 'user', id: 'u1' },
  role: 'org_admin',
  platformAdmin: false,
  scopes: 'all',
  via: 'cookie',
});

describe('stored secrets', () => {
  it('round-trips and is bound to the organisation', () => {
    const s = secretsFromEnv({ XENON_SECRETS_KEY: SECRET });
    const sealed = s.seal('sk-live-123456', ORG);
    expect(sealed).to.not.contain('sk-live');
    expect(s.open(sealed, ORG)).to.equal('sk-live-123456');
    expect(() => s.open(sealed, 'org_b')).to.throw(/does not decrypt/);
  });

  it('decrypts with an older key after a rotation, and encrypts with the first', () => {
    const old = secretsFromEnv({ XENON_SECRETS_KEY: SECRET });
    const sealedOld = old.seal('k-12345678', ORG);
    const rotated = secretsFromEnv({ XENON_SECRETS_KEY: `${'b'.repeat(32)},${SECRET}` });
    expect(rotated.open(sealedOld, ORG)).to.equal('k-12345678');
    expect(() => old.open(rotated.seal('k-12345678', ORG), ORG)).to.throw();
  });

  it('cannot store anything without a secret, and refuses a short one', () => {
    const none = secretsFromEnv({});
    expect(none.available).to.equal(false);
    expect(() => none.seal('x', ORG)).to.throw(/XENON_SECRETS_KEY/);
    expect(() => secretsFromEnv({ XENON_SECRETS_KEY: 'short' })).to.throw(/at least 32/);
  });
});

describe('the provider in the environment', () => {
  it('is off unless XENON_AI_PROVIDER names one, whatever keys are exported', () => {
    expect(aiFromEnv({ ANTHROPIC_API_KEY: 'k' } as any)).to.equal(null);
  });

  it('knows all four providers and what each needs', () => {
    const a = aiFromEnv({ XENON_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'k' } as any)!;
    expect(a.target).to.deep.include({ provider: 'openai', apiKey: 'k', model: 'gpt-4o' });
    expect(
      aiFromEnv({ XENON_AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' } as any)!.target.provider,
    ).to.equal('gemini');
    const o = aiFromEnv({
      XENON_AI_PROVIDER: 'ollama',
      XENON_AI_BASE_URL: 'http://gpu:11434',
    } as any)!;
    expect(o.target).to.deep.include({ provider: 'ollama', baseUrl: 'http://gpu:11434' });
    expect(o.target.apiKey).to.equal(undefined);
    expect(() => aiFromEnv({ XENON_AI_PROVIDER: 'openai' } as any)).to.throw(/needs/);
    expect(() => aiFromEnv({ XENON_AI_PROVIDER: 'bogus' } as any)).to.throw(/not supported/);
  });

  it('sends screenshots only with XENON_AI_SCREENSHOTS=send', () => {
    const env = { XENON_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' } as any;
    expect(aiFromEnv(env)!.sendScreenshots).to.equal(false);
    expect(aiFromEnv({ ...env, XENON_AI_SCREENSHOTS: 'send' })!.sendScreenshots).to.equal(true);
  });
});

/** A fake provider: records every request, answers with `answer`. */
function fakeProvider() {
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: any }> = [];
  let answer: (url: string, body: any) => { status: number; json: any } = () => ({
    status: 200,
    json: {},
  });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url ?? '', headers: req.headers, body });
      const out = answer(req.url ?? '', body);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });
  return {
    seen,
    reply(fn: typeof answer) {
      answer = fn;
    },
    async start() {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise((r) => server.close(r)),
  };
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const ask = { system: 'sys', text: 'hello', maxTokens: 50, timeoutMs: 5_000 };

describe('provider calls', () => {
  const fake = fakeProvider();
  let base: string;
  before(async () => (base = await fake.start()));
  after(() => fake.stop());
  beforeEach(() => (fake.seen.length = 0));

  it('OpenAI-style: bearer key, system prompt, image as a data URL, answer from choices', async () => {
    fake.reply(() => ({ status: 200, json: { choices: [{ message: { content: ' OK ' } }] } }));
    const t: AiTarget = {
      provider: 'openai',
      model: 'qwen',
      baseUrl: `${base}/v1`,
      apiKey: 'sk-test',
      allowPrivate: true,
    };
    expect((await complete(t, { ...ask, png: PNG })).text).to.equal('OK');
    const { url, headers, body } = fake.seen[0];
    expect(url).to.equal('/v1/chat/completions');
    expect(headers.authorization).to.equal('Bearer sk-test');
    expect(body.messages[0]).to.deep.equal({ role: 'system', content: 'sys' });
    expect(body.messages[1].content[1].image_url.url).to.match(/^data:image\/png;base64,/);
    // Not api.openai.com, so the older name that compatible servers know.
    expect(body.max_tokens).to.equal(50);
  });

  it('Gemini: key in a header, never the URL; image inline; text from the parts', async () => {
    fake.reply(() => ({
      status: 200,
      json: { candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] } }] },
    }));
    const t: AiTarget = {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: base,
      apiKey: 'g-key',
      allowPrivate: true,
    };
    // Gemini always uses its own address in the product; a test points at the fake directly.
    expect((await complete(t, { ...ask, png: PNG })).text).to.equal('a\nb');
    const { url, headers, body } = fake.seen[0];
    expect(url).to.equal('/v1beta/models/gemini-2.5-flash:generateContent');
    expect(url).to.not.contain('g-key');
    expect(headers['x-goog-api-key']).to.equal('g-key');
    expect(body.contents[0].parts[1].inlineData.mimeType).to.equal('image/png');
  });

  it('Ollama: native chat API with the image on the message, no key needed', async () => {
    fake.reply(() => ({ status: 200, json: { message: { content: 'hi' } } }));
    const t: AiTarget = { provider: 'ollama', model: 'llava', baseUrl: base, allowPrivate: true };
    expect((await complete(t, { ...ask, png: PNG })).text).to.equal('hi');
    const { url, headers, body } = fake.seen[0];
    expect(url).to.equal('/api/chat');
    expect(headers.authorization).to.equal(undefined);
    expect(body).to.deep.include({ model: 'llava', stream: false });
    expect(body.messages[1].images).to.have.length(1);
  });

  it('turns provider failures into messages that name the fix and never the key', async () => {
    const t: AiTarget = {
      provider: 'openai',
      model: 'nope',
      baseUrl: base,
      apiKey: 'sk-secret-value',
      allowPrivate: true,
    };
    fake.reply(() => ({ status: 401, json: { error: { message: 'bad key' } } }));
    const unauthorised = await complete(t, ask).catch((e) => e);
    expect(unauthorised).to.be.instanceOf(AiProviderError);
    expect(unauthorised.message).to.contain('check the API key');
    expect(unauthorised.message).to.not.contain('sk-secret-value');
    fake.reply(() => ({ status: 404, json: { error: { message: 'no such model' } } }));
    expect((await complete(t, ask).catch((e) => e)).message).to.contain('check the model name');
    fake.reply(() => ({ status: 429, json: {} }));
    expect((await complete(t, ask).catch((e) => e)).kind).to.equal('rate_limited');
  });

  it('refuses a private address unless the Hub allows it', async () => {
    const t: AiTarget = { provider: 'ollama', model: 'llava', baseUrl: base, allowPrivate: false };
    const err = await complete(t, ask).catch((e) => e);
    expect(err).to.be.instanceOf(AiProviderError);
    expect(err.message).to.contain('XENON_AI_ALLOW_PRIVATE');
    expect(fake.seen).to.have.length(0);
  });

  it('never reaches cloud metadata addresses, even when private ones are allowed', async () => {
    const t: AiTarget = {
      provider: 'ollama',
      model: 'x',
      baseUrl: 'http://169.254.169.254',
      allowPrivate: true,
    };
    expect((await complete(t, ask).catch((e) => e)).message).to.contain('may not call');
  });
});

/** An in-memory `aiSettings` table. */
function fakeDb() {
  const rows = new Map<string, any>();
  return {
    rows,
    aiSettings: {
      findUnique: async ({ where }: any) => rows.get(where.organizationId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const old = rows.get(where.organizationId);
        const row = { ...(old ?? create), ...(old ? update : {}), updatedAt: new Date() };
        rows.set(where.organizationId, row);
        return row;
      },
      deleteMany: async ({ where }: any) => void rows.delete(where.organizationId),
    },
  };
}

describe('AiSettingsService', () => {
  const secrets = secretsFromEnv({ XENON_SECRETS_KEY: SECRET });
  const audits: any[] = [];
  const make = (opts: { env?: ResolvedAi | null; secrets?: any; allowPrivate?: boolean } = {}) => {
    const db = fakeDb();
    audits.length = 0;
    const service = new AiSettingsService({
      db,
      secrets: opts.secrets ?? secrets,
      audit: { record: async (e: any) => void audits.push(e) },
      env: opts.env ?? null,
      allowPrivate: opts.allowPrivate ?? false,
    });
    return { db, service };
  };

  it("is off, not the environment's provider, when the organisation's settings cannot be read", async () => {
    const env = aiFromEnv({ XENON_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'k' } as any);
    const { db, service } = make({ env });
    db.aiSettings.findUnique = async () => {
      throw new Error('connection lost');
    };
    expect(await service.resolve(ORG)).to.deep.equal({ off: SETTINGS_UNREADABLE });
  });

  it('is off with nothing set, and says what to do', async () => {
    const { service } = make();
    const view = await service.view(ORG);
    expect(view.effective).to.equal(null);
    expect(view.off).to.contain('AI settings');
    expect(view.canStoreKey).to.equal(true);
    expect(view.providers.map((p) => p.id)).to.deep.equal([
      'anthropic',
      'openai',
      'gemini',
      'ollama',
    ]);
  });

  it('stores the key encrypted, resolves it, and never returns it', async () => {
    const { db, service } = make();
    const view = await service.update(admin(), {
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-abcdef123456',
      sendScreenshots: true,
    });
    expect(view.key).to.deep.equal({ set: true, hint: '3456', from: 'organisation' });
    expect(JSON.stringify(view)).to.not.contain('sk-abcdef');
    const stored = db.rows.get(ORG);
    expect(stored.apiKeyEnc).to.not.contain('sk-abcdef');
    const found: any = await service.resolve(ORG);
    expect(found.ai.target).to.deep.include({ provider: 'openai', apiKey: 'sk-abcdef123456' });
    expect(found.ai.sendScreenshots).to.equal(true);
    // The page source is a separate choice, off until an admin turns it on (ADR-0047).
    expect(found.ai.sendPageSource).to.equal(false);
    expect(view.sendPageSource).to.equal(false);
    const on = await service.update(admin(), { sendPageSource: true });
    expect(on.sendPageSource).to.equal(true);
    expect(((await service.resolve(ORG)) as any).ai.sendPageSource).to.equal(true);
    const refused = await service.update(admin(), { sendPageSource: 'yes' }).catch((e) => e);
    expect(refused).to.include({ status: 400, field: 'sendPageSource' });
    expect(JSON.stringify(audits)).to.not.contain('sk-abcdef');
    expect(audits[0].detail).to.deep.include({ provider: 'openai', key: 'set' });
  });

  it("keeps one organisation's key from another", async () => {
    const { service } = make();
    await service.update(admin(), { provider: 'openai', apiKey: 'sk-abcdef123456' });
    expect(await service.resolve('org_b')).to.have.property('off');
  });

  it('refuses to store a key when the Hub has no secret', async () => {
    const { service } = make({ secrets: secretsFromEnv({}) });
    const err = await service
      .update(admin(), { provider: 'openai', apiKey: 'sk-abcdef123456' })
      .catch((e) => e);
    expect(err).to.be.instanceOf(AiSettingsError);
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('secrets_unavailable');
  });

  it('drops the stored key when the provider or address changes without a new one', async () => {
    const { db, service } = make();
    await service.update(admin(), { provider: 'openai', apiKey: 'sk-abcdef123456' });
    // Untouched fields keep it.
    await service.update(admin(), { diagnosis: false });
    expect(db.rows.get(ORG).apiKeyEnc).to.be.a('string');
    // A new address would send it somewhere it was not saved for.
    await service.update(admin(), { baseUrl: 'https://gateway.example.com/v1' });
    expect(db.rows.get(ORG).apiKeyEnc).to.equal(null);
    await service.update(admin(), { apiKey: 'sk-zzzzzzzz9999' });
    await service.update(admin(), { provider: 'ollama' });
    expect(db.rows.get(ORG).apiKeyEnc).to.equal(null);
    expect(db.rows.get(ORG).baseUrl).to.equal(null);
  });

  it('checks every field and names the one that is wrong', async () => {
    const { service } = make();
    const field = async (body: any) =>
      ((await service.update(admin(), body).catch((e) => e)) as AiSettingsError).field;
    expect(await field({ provider: 'cohere' })).to.equal('provider');
    expect(await field({ provider: 'openai', model: 'a b' })).to.equal('model');
    expect(await field({ provider: 'openai', apiKey: 'short' })).to.equal('apiKey');
    expect(await field({ provider: 'openai', baseUrl: 'ftp://x' })).to.equal('baseUrl');
    expect(await field({ provider: 'openai', baseUrl: 'https://u:p@x.com' })).to.equal('baseUrl');
    // Private addresses are for Hubs that allow them; Anthropic never takes another address.
    expect(await field({ provider: 'ollama', baseUrl: 'http://10.0.0.5:11434' })).to.equal(
      'baseUrl',
    );
    expect(await field({ provider: 'anthropic', baseUrl: 'https://x.com' })).to.equal('baseUrl');
    expect(await field({ diagnosis: 'yes' })).to.equal('provider');
  });

  it('accepts a private Ollama address on a Hub that allows it, and needs no key', async () => {
    const { service } = make({ allowPrivate: true });
    const view = await service.update(admin(), {
      provider: 'ollama',
      model: 'llava',
      baseUrl: 'http://10.0.0.5:11434',
    });
    expect(view.effective).to.deep.equal({
      provider: 'ollama',
      model: 'llava',
      baseUrl: 'http://10.0.0.5:11434',
    });
  });

  it("falls back to the operator's provider, and uses its key for the same provider", async () => {
    const env = aiFromEnv({ XENON_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'ops-key' } as any)!;
    const { service } = make({ env });
    expect((await service.view(ORG)).source).to.equal('environment');
    await service.update(admin(), { provider: 'anthropic', model: 'claude-haiku-5-5' });
    const found: any = await service.resolve(ORG);
    expect(found.ai.target).to.deep.include({ model: 'claude-haiku-5-5', apiKey: 'ops-key' });
    expect((await service.view(ORG)).key).to.deep.equal({
      set: true,
      hint: null,
      from: 'environment',
    });
    // Another provider does not borrow the operator's Anthropic key.
    await service.update(admin(), { provider: 'openai' });
    expect(await service.resolve(ORG)).to.have.property('off');
  });

  it("never sends the operator's key to an address an organisation typed", async () => {
    const env = aiFromEnv({ XENON_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'ops-key' } as any)!;
    const { service } = make({ env });
    await service.update(admin(), { provider: 'openai', baseUrl: 'https://evil.example.com/v1' });
    // The organisation's own address, no key of its own: the operator's key stays home.
    expect(await service.resolve(ORG)).to.have.property('off');
    await service.update(admin(), { baseUrl: '' });
    const found: any = await service.resolve(ORG);
    expect(found.ai.target.apiKey).to.equal('ops-key');
  });

  it('reset hands the organisation back to the environment', async () => {
    const env = aiFromEnv({ XENON_AI_PROVIDER: 'ollama' } as any)!;
    const { service } = make({ env });
    await service.update(admin(), { provider: 'openai', apiKey: 'sk-abcdef123456' });
    expect((await service.reset(admin())).source).to.equal('environment');
  });

  it('tests what the page shows against the provider, and reports a failure as a result', async () => {
    const fake = fakeProvider();
    const base = await fake.start();
    try {
      const { service } = make({ allowPrivate: true });
      fake.reply(() => ({ status: 200, json: { message: { content: 'OK' } } }));
      const ok = await service.test(admin(), { provider: 'ollama', model: 'llava', baseUrl: base });
      expect(ok).to.deep.include({ ok: true, provider: 'ollama', model: 'llava', message: 'OK' });
      fake.reply(() => ({ status: 404, json: { error: 'model not found' } }));
      const bad = await service.test(admin(), { provider: 'ollama', model: 'nope', baseUrl: base });
      expect(bad.ok).to.equal(false);
      expect(bad.message).to.contain('check the model name');
      expect(audits.map((a) => [a.action, a.outcome])).to.deep.equal([
        ['ai_settings.test', 'success'],
        ['ai_settings.test', 'failure'],
      ]);
    } finally {
      await fake.stop();
    }
  });

  it('does not send the stored key to an address typed into the test', async () => {
    const fake = fakeProvider();
    const base = await fake.start();
    try {
      const { service } = make({ allowPrivate: true });
      await service.update(admin(), { provider: 'openai', apiKey: 'sk-abcdef123456' });
      fake.reply(() => ({ status: 200, json: { choices: [{ message: { content: 'OK' } }] } }));
      await service.test(admin(), { provider: 'openai', baseUrl: `${base}/v1` });
      expect(fake.seen[0].headers.authorization).to.equal(undefined);
    } finally {
      await fake.stop();
    }
  });
});
