/**
 * Which AI provider answers for an organisation (docs/adr/0043): failure diagnosis (ADR-0036) and
 * the vision commands (ADR-0041). Set on the dashboard (`/xenon/api/v1/ai`), else by the Hub's
 * environment, else off.
 *
 * The API key is stored encrypted (`secrets.ts`) and is never returned by anything: the page sees
 * only that one is set and its last four characters. Moving a stored key somewhere else is the
 * thing to prevent, so changing the provider or the address drops the stored key unless a new one
 * comes with the change.
 */
import { createLogger } from '@xenon-device-management/core';
import { audited, type AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';
import {
  AI_PROVIDERS,
  DEFAULT_ANTHROPIC_MODEL,
  PROVIDER_INFO,
  AiProviderError,
  baseUrlProblemFor,
  complete,
  isProviderName,
  type AiProviderName,
  type AiTarget,
  type ProviderInfo,
} from './providers';
import { SecretsError, SecretsUnavailable, type Secrets } from './secrets';

const log = createLogger('AiSettings');

const MODEL_MAX = 200;
const KEY_MIN = 8;
const KEY_MAX = 512;

export class AiSettingsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly field?: string,
    readonly code = 'bad_request',
  ) {
    super(message);
  }
}

/** What a call needs to know: where to send it, and what the organisation allows to be sent. */
export interface ResolvedAi {
  target: AiTarget;
  source: 'organisation' | 'environment';
  diagnosis: boolean;
  sendScreenshots: boolean;
  /** Whether the LLM healing tier may send a redacted page source (ADR-0047). Off by default. */
  sendPageSource: boolean;
}

export type Resolution = { ai: ResolvedAi } | { off: string };

/** What the AI features ask for the provider in effect; `AiSettingsService` is the real one. */
export interface AiResolver {
  resolve(organizationId: string): Promise<Resolution>;
}

/** One provider for every organisation: the operator's environment, and tests. */
export function fixedAi(ai: ResolvedAi | null): AiResolver {
  return { resolve: async () => (ai ? { ai } : { off: NOT_CONFIGURED }) };
}

export const NOT_CONFIGURED =
  'No AI provider is configured, so nothing was sent. An organisation admin chooses one in the ' +
  "dashboard's AI settings, or the lab's operator sets XENON_AI_PROVIDER (docs/adr/0043).";

export const SETTINGS_UNREADABLE =
  "This organisation's AI settings could not be read just now, so nothing was sent.";

const ENV_KEYS: Record<AiProviderName, string[]> = {
  anthropic: ['XENON_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  openai: ['XENON_OPENAI_API_KEY', 'OPENAI_API_KEY'],
  gemini: ['XENON_GEMINI_API_KEY', 'GEMINI_API_KEY'],
  ollama: ['XENON_OLLAMA_API_KEY'],
};

/**
 * The operator's provider from the environment, or null when none is named. Throws on a provider
 * Xenon does not run or one named without its key, so a mistake stops the start instead of
 * quietly sending lab data somewhere else. A key exported for something else turns nothing on:
 * `XENON_AI_PROVIDER` is what does.
 */
export function aiFromEnv(env: NodeJS.ProcessEnv): ResolvedAi | null {
  const provider = (env.XENON_AI_PROVIDER ?? '').trim().toLowerCase();
  if (!provider || provider === 'none') return null;
  if (!isProviderName(provider)) {
    throw new Error(
      `XENON_AI_PROVIDER=${provider} is not supported; use ${AI_PROVIDERS.join(', ')} or leave it unset`,
    );
  }
  const apiKey = ENV_KEYS[provider].map((k) => env[k]?.trim()).find(Boolean);
  if (!apiKey && PROVIDER_INFO[provider].keyRequired) {
    throw new Error(
      `XENON_AI_PROVIDER=${provider} needs ${ENV_KEYS[provider][0]} (or ${ENV_KEYS[provider][1]})`,
    );
  }
  const baseUrl = env.XENON_AI_BASE_URL?.trim();
  return {
    target: {
      provider,
      model: env.XENON_AI_MODEL?.trim() || PROVIDER_INFO[provider].defaultModel,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      // The operator wrote this environment; it may name its own machine.
      allowPrivate: true,
    },
    source: 'environment',
    diagnosis: true,
    sendScreenshots: (env.XENON_AI_SCREENSHOTS ?? '').trim().toLowerCase() === 'send',
    sendPageSource: (env.XENON_AI_PAGE_SOURCE ?? '').trim().toLowerCase() === 'send',
  };
}

export interface AiSettingsView {
  provider: AiProviderName | null;
  model: string | null;
  baseUrl: string | null;
  diagnosis: boolean;
  sendScreenshots: boolean;
  sendPageSource: boolean;
  /** `organisation` when saved here, `environment` when the Hub's environment decides, else null. */
  source: 'organisation' | 'environment' | null;
  key: { set: boolean; hint: string | null; from: 'organisation' | 'environment' | null };
  /** What is in effect, with the key's value left out. */
  effective: {
    provider: AiProviderName;
    model: string;
    baseUrl: string | null;
  } | null;
  /** Why nothing is in effect, when nothing is. */
  off: string | null;
  /** Whether a key can be stored (the Hub has a secret to encrypt with). */
  canStoreKey: boolean;
  /** Whether the Hub may call a private or local address (an Ollama on the same network). */
  allowPrivate: boolean;
  providers: ProviderInfo[];
  updatedAt: string | null;
}

export interface AiTestResult {
  ok: boolean;
  provider: AiProviderName;
  model: string;
  latencyMs: number;
  /** What the provider answered, trimmed, or why the call failed. */
  message: string;
}

export class AiSettingsService {
  private readonly db: any;
  private readonly secrets: Secrets;
  private readonly audit: AuditSink | undefined;
  private readonly env: ResolvedAi | null;
  private readonly allowPrivate: boolean;

  constructor(opts: {
    db: any;
    secrets: Secrets;
    audit?: AuditSink | null;
    /** The operator's provider (`aiFromEnv`). */
    env?: ResolvedAi | null;
    /** `XENON_AI_ALLOW_PRIVATE`. */
    allowPrivate?: boolean;
  }) {
    this.db = opts.db;
    this.secrets = opts.secrets;
    this.audit = opts.audit ?? undefined;
    this.env = opts.env ?? null;
    this.allowPrivate = opts.allowPrivate === true;
  }

  /** The provider in effect for an organisation, or why there is none. Never throws. */
  async resolve(organizationId: string): Promise<Resolution> {
    let row: any;
    try {
      row = await this.db.aiSettings.findUnique({ where: { organizationId } });
    } catch (err) {
      log.warn(`AI settings could not be read: ${(err as Error).message}`);
      // Never the environment's provider instead: the organisation may have chosen another, or
      // turned sending off, and an outage must not send its data where it did not choose.
      return { off: SETTINGS_UNREADABLE };
    }
    if (!row) return this.env ? { ai: this.env } : { off: NOT_CONFIGURED };
    const provider = row.provider as AiProviderName;
    if (!isProviderName(provider)) return { off: NOT_CONFIGURED };
    let apiKey: string | undefined;
    if (row.apiKeyEnc) {
      try {
        apiKey = this.secrets.open(row.apiKeyEnc, organizationId);
      } catch (err) {
        const why = err instanceof SecretsError ? err.message : 'the stored key cannot be read';
        return {
          off: `The AI API key stored for this organisation cannot be used: ${why}. Save it again in the AI settings.`,
        };
      }
    } else if (
      this.env?.target.provider === provider &&
      (row.baseUrl ?? null) === (this.env.target.baseUrl ?? null)
    ) {
      // The operator's key for the same provider serves an organisation that stored none, but
      // only at the address the operator chose: never at one an organisation admin typed.
      apiKey = this.env.target.apiKey;
    }
    if (!apiKey && PROVIDER_INFO[provider].keyRequired) {
      return {
        off: `${PROVIDER_INFO[provider].name} needs an API key. Add one in the dashboard's AI settings.`,
      };
    }
    return {
      ai: {
        target: {
          provider,
          model: row.model || PROVIDER_INFO[provider].defaultModel,
          ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          allowPrivate: this.allowPrivate,
        },
        source: 'organisation',
        diagnosis: row.diagnosis !== false,
        sendScreenshots: row.sendScreenshots === true,
        sendPageSource: row.sendPageSource === true,
      },
    };
  }

  async view(organizationId: string): Promise<AiSettingsView> {
    const row = await this.db.aiSettings.findUnique({ where: { organizationId } });
    const resolution = await this.resolve(organizationId);
    const ai = 'ai' in resolution ? resolution.ai : null;
    const provider = row && isProviderName(row.provider) ? (row.provider as AiProviderName) : null;
    const envProvider = this.env?.target.provider ?? null;
    return {
      provider: provider ?? envProvider,
      model: row ? (row.model ?? null) : (this.env?.target.model ?? null),
      baseUrl: row ? (row.baseUrl ?? null) : (this.env?.target.baseUrl ?? null),
      diagnosis: row ? row.diagnosis !== false : (this.env?.diagnosis ?? true),
      sendScreenshots: row ? row.sendScreenshots === true : (this.env?.sendScreenshots ?? false),
      sendPageSource: row ? row.sendPageSource === true : (this.env?.sendPageSource ?? false),
      source: row ? 'organisation' : this.env ? 'environment' : null,
      key: row?.apiKeyEnc
        ? { set: true, hint: row.apiKeyHint ?? null, from: 'organisation' }
        : ai?.target.apiKey
          ? { set: true, hint: null, from: 'environment' }
          : { set: false, hint: null, from: null },
      effective: ai
        ? {
            provider: ai.target.provider,
            model: ai.target.model,
            baseUrl: ai.target.baseUrl ?? null,
          }
        : null,
      off: 'off' in resolution ? resolution.off : null,
      canStoreKey: this.secrets.available,
      allowPrivate: this.allowPrivate,
      providers: AI_PROVIDERS.map((p) => PROVIDER_INFO[p]),
      updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    };
  }

  async update(principal: Principal, body: Record<string, unknown>): Promise<AiSettingsView> {
    const orgId = principal.orgId;
    const existing = await this.db.aiSettings.findUnique({ where: { organizationId: orgId } });
    const has = (k: string) => body[k] !== undefined;

    let provider: AiProviderName;
    if (has('provider')) {
      if (!isProviderName(body.provider)) {
        throw new AiSettingsError(
          `provider must be one of ${AI_PROVIDERS.join(', ')}`,
          400,
          'provider',
        );
      }
      provider = body.provider;
    } else if (existing && isProviderName(existing.provider)) {
      provider = existing.provider;
    } else {
      throw new AiSettingsError('choose a provider', 400, 'provider');
    }

    const optionalText = (field: 'model' | 'baseUrl'): string | null | undefined => {
      if (!has(field)) return undefined;
      const v = body[field];
      if (v === null) return null;
      if (typeof v !== 'string') throw new AiSettingsError(`${field} must be text`, 400, field);
      return v.trim() === '' ? null : v.trim();
    };
    const model = optionalText('model');
    if (
      model &&
      (model.length > MODEL_MAX ||
        [...model].some((c) => /\s/.test(c) || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
    ) {
      throw new AiSettingsError(
        `model must be a model name with no spaces, at most ${MODEL_MAX} characters`,
        400,
        'model',
      );
    }
    const baseUrl = optionalText('baseUrl');
    if (baseUrl) {
      const why = baseUrlProblemFor(provider, baseUrl, this.allowPrivate);
      if (why) throw new AiSettingsError(`baseUrl ${why}`, 400, 'baseUrl');
    }
    for (const flag of ['diagnosis', 'sendScreenshots', 'sendPageSource'] as const) {
      if (has(flag) && typeof body[flag] !== 'boolean') {
        throw new AiSettingsError(`${flag} must be true or false`, 400, flag);
      }
    }

    let newKey: string | undefined;
    if (has('apiKey') && body.apiKey !== '' && body.apiKey !== null) {
      const k = body.apiKey;
      if (
        typeof k !== 'string' ||
        k.trim().length < KEY_MIN ||
        k.trim().length > KEY_MAX ||
        /\s/.test(k.trim())
      ) {
        throw new AiSettingsError(
          `apiKey must be ${KEY_MIN} to ${KEY_MAX} characters with no spaces`,
          400,
          'apiKey',
        );
      }
      newKey = k.trim();
      if (!this.secrets.available) {
        throw new AiSettingsError(
          'This Hub cannot store a key: set XENON_SECRETS_KEY (32 characters or more) and restart it, or give the Hub the key in its environment.',
          409,
          'apiKey',
          'secrets_unavailable',
        );
      }
    }

    const keepKey =
      !!existing?.apiKeyEnc &&
      newKey === undefined &&
      body.clearApiKey !== true &&
      existing.provider === provider &&
      // The stored key goes only where it was saved for: a changed address needs it typed again.
      (baseUrl === undefined || (baseUrl ?? null) === (existing.baseUrl ?? null));

    const data = {
      provider,
      ...(model !== undefined ? { model } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(has('diagnosis') ? { diagnosis: body.diagnosis as boolean } : {}),
      ...(has('sendScreenshots') ? { sendScreenshots: body.sendScreenshots as boolean } : {}),
      ...(has('sendPageSource') ? { sendPageSource: body.sendPageSource as boolean } : {}),
      ...(newKey !== undefined
        ? { apiKeyEnc: this.sealKey(newKey, orgId), apiKeyHint: newKey.slice(-4) }
        : keepKey
          ? {}
          : { apiKeyEnc: null, apiKeyHint: null }),
      updatedBy: principal.actor.id,
    };
    // A provider change without a model starts from the new provider's own default.
    if (existing && existing.provider !== provider && model === undefined) {
      (data as any).model = null;
    }
    // Nor does a provider's address carry over to another provider.
    if (existing && existing.provider !== provider && baseUrl === undefined) {
      (data as any).baseUrl = null;
    }

    await audited(
      this.audit,
      {
        orgId,
        action: 'ai_settings.update',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        // Never the key or the address: which provider and model, and what happened to the key.
        detail: {
          provider,
          model: (data as any).model ?? existing?.model ?? null,
          key:
            newKey !== undefined
              ? 'set'
              : keepKey
                ? 'unchanged'
                : existing?.apiKeyEnc
                  ? 'removed'
                  : 'none',
          diagnosis: (data as any).diagnosis ?? existing?.diagnosis ?? true,
          sendScreenshots: (data as any).sendScreenshots ?? existing?.sendScreenshots ?? false,
          sendPageSource: (data as any).sendPageSource ?? existing?.sendPageSource ?? false,
        },
      },
      () =>
        this.db.aiSettings.upsert({
          where: { organizationId: orgId },
          create: {
            organizationId: orgId,
            diagnosis: true,
            sendScreenshots: false,
            sendPageSource: false,
            ...data,
          },
          update: data,
        }),
    );
    return this.view(orgId);
  }

  /** Removes the organisation's own settings, so the Hub's environment (or nothing) applies. */
  async reset(principal: Principal): Promise<AiSettingsView> {
    const orgId = principal.orgId;
    await audited(
      this.audit,
      {
        orgId,
        action: 'ai_settings.update',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        detail: { reset: true },
      },
      () => this.db.aiSettings.deleteMany({ where: { organizationId: orgId } }),
    );
    return this.view(orgId);
  }

  /**
   * Asks the provider a trivial question with what the page shows, saved or not, so a key can be
   * checked before it is kept. A key not typed again is the stored one, and only for the provider
   * and address it was saved for.
   */
  async test(principal: Principal, body: Record<string, unknown>): Promise<AiTestResult> {
    const orgId = principal.orgId;
    const resolution = await this.resolve(orgId);
    const saved = 'ai' in resolution ? resolution.ai.target : null;
    const provider = isProviderName(body.provider) ? body.provider : saved?.provider;
    if (!provider) throw new AiSettingsError('choose a provider to test', 400, 'provider');
    const text = (k: string) =>
      typeof body[k] === 'string' && (body[k] as string).trim()
        ? (body[k] as string).trim()
        : undefined;
    const baseUrl = body.baseUrl !== undefined ? text('baseUrl') : saved?.baseUrl;
    if (baseUrl) {
      const why = baseUrlProblemFor(provider, baseUrl, this.allowPrivate);
      if (why) throw new AiSettingsError(`baseUrl ${why}`, 400, 'baseUrl');
    }
    const typedKey = text('apiKey');
    const sameDestination =
      saved?.provider === provider && (baseUrl ?? null) === (saved?.baseUrl ?? null);
    const target: AiTarget = {
      provider,
      model:
        text('model') ??
        (saved?.provider === provider ? saved.model : PROVIDER_INFO[provider].defaultModel),
      ...(baseUrl ? { baseUrl } : {}),
      ...(typedKey
        ? { apiKey: typedKey }
        : sameDestination && saved?.apiKey
          ? { apiKey: saved.apiKey }
          : {}),
      allowPrivate: this.allowPrivate,
    };
    const started = Date.now();
    let result: AiTestResult;
    try {
      const answer = await complete(target, {
        system: 'You answer with one word.',
        text: 'Reply with the single word OK.',
        maxTokens: 32,
        timeoutMs: 20_000,
      });
      result = {
        ok: true,
        provider,
        model: target.model,
        latencyMs: Date.now() - started,
        message: answer.text.slice(0, 80) || '(an empty answer)',
      };
    } catch (err) {
      result = {
        ok: false,
        provider,
        model: target.model,
        latencyMs: Date.now() - started,
        message: err instanceof AiProviderError ? err.message : `${provider} could not be called`,
      };
    }
    await this.audit?.record({
      orgId,
      action: 'ai_settings.test',
      actor: actorOf(principal),
      target: { type: 'organization', id: orgId },
      outcome: result.ok ? 'success' : 'failure',
      detail: { provider, model: target.model, latencyMs: result.latencyMs },
    } as any);
    return result;
  }

  private sealKey(key: string, orgId: string): string {
    try {
      return this.secrets.seal(key, orgId);
    } catch (err) {
      if (err instanceof SecretsUnavailable) {
        throw new AiSettingsError(err.message, 409, 'apiKey', 'secrets_unavailable');
      }
      throw err;
    }
  }
}

export { DEFAULT_ANTHROPIC_MODEL };
