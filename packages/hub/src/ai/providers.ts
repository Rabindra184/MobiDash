/**
 * The AI providers Xenon can ask (docs/adr/0043), behind one call: a system prompt, some text and
 * optionally one PNG in, text out. Anthropic goes through its SDK; OpenAI (and anything that
 * speaks its chat API: Azure OpenAI gateways, OpenRouter, vLLM, LM Studio, Groq, Together),
 * Gemini and Ollama are plain HTTPS calls through the guarded client in `http.ts`, so no extra
 * dependency and no unguarded address.
 */
import Anthropic from '@anthropic-ai/sdk';
import { AiHttpError, baseUrlProblem, postJson } from './http';

export const AI_PROVIDERS = ['anthropic', 'openai', 'gemini', 'ollama'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

export interface ProviderInfo {
  id: AiProviderName;
  name: string;
  /** Whether a call fails without a key. */
  keyRequired: boolean;
  /** Whether the provider may be pointed at another address, and the one it uses otherwise. */
  baseUrl: { allowed: boolean; default: string };
  defaultModel: string;
  /** Examples for the model field; any model name the provider accepts works. */
  models: string[];
  note: string;
}

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

export const PROVIDER_INFO: Record<AiProviderName, ProviderInfo> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    keyRequired: true,
    baseUrl: { allowed: false, default: 'https://api.anthropic.com' },
    defaultModel: DEFAULT_ANTHROPIC_MODEL,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    note: 'Reads screenshots. Best answers for failure diagnosis and visual checks.',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI or compatible',
    keyRequired: true,
    baseUrl: { allowed: true, default: 'https://api.openai.com/v1' },
    defaultModel: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1'],
    note: 'Also any server with an OpenAI-style chat API (Azure gateway, OpenRouter, vLLM, LM Studio): set its address.',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    keyRequired: true,
    baseUrl: { allowed: false, default: 'https://generativelanguage.googleapis.com' },
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    note: 'Reads screenshots.',
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (local models)',
    keyRequired: false,
    baseUrl: { allowed: true, default: 'http://localhost:11434' },
    defaultModel: 'llama3.2-vision',
    models: ['llama3.2-vision', 'llava', 'qwen2.5vl', 'llama3.1'],
    note: 'Runs on your own machine. Screenshot checks need a vision model. The Hub must be allowed to reach private addresses (XENON_AI_ALLOW_PRIVATE=1).',
  },
};

export const isProviderName = (v: unknown): v is AiProviderName =>
  typeof v === 'string' && (AI_PROVIDERS as readonly string[]).includes(v);

/** Where and how one call goes; what `AiSettingsService.resolve` hands out. */
export interface AiTarget {
  provider: AiProviderName;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** Loopback and private addresses may be called (the Hub's setting, or the operator's own env). */
  allowPrivate: boolean;
}

export interface Completion {
  text: string;
}

export interface CompletionRequest {
  system: string;
  text: string;
  png?: Buffer;
  maxTokens: number;
  timeoutMs: number;
  /** Anthropic only: retries the SDK makes. */
  retries?: number;
  signal?: AbortSignal;
}

/** A provider call that failed; `message` is safe to show a person and quotes no request. */
export class AiProviderError extends Error {
  constructor(
    readonly kind: 'rate_limited' | 'declined' | 'http' | 'unreachable' | 'unreadable' | 'config',
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const trimBase = (s: string) => s.replace(/\/+$/, '');

function fromHttp(err: unknown, provider: AiProviderName): AiProviderError {
  if (err instanceof AiProviderError) return err;
  if (err instanceof AiHttpError) {
    if (err.code === 'http') {
      if (err.status === 429) {
        return new AiProviderError('rate_limited', `${provider} is rate limiting this lab`, 429);
      }
      const why = err.detail ? `: ${err.detail}` : '';
      const hint =
        err.status === 401 || err.status === 403
          ? ' (check the API key)'
          : err.status === 404
            ? ' (check the model name and address)'
            : '';
      return new AiProviderError(
        'http',
        `${provider} answered ${err.status}${hint}${why}`,
        err.status,
      );
    }
    if (err.code === 'refused_address') {
      return new AiProviderError(
        'unreachable',
        `${provider} is at an address this Hub may not call (private addresses need XENON_AI_ALLOW_PRIVATE=1)`,
      );
    }
    if (err.code === 'unreadable' || err.code === 'too_large') {
      return new AiProviderError('unreadable', `${provider} answered something unreadable`);
    }
    return new AiProviderError('unreachable', `${provider} could not be reached (${err.code})`);
  }
  return new AiProviderError('unreachable', `${provider} could not be reached`);
}

export async function complete(target: AiTarget, req: CompletionRequest): Promise<Completion> {
  switch (target.provider) {
    case 'anthropic':
      return anthropic(target, req);
    case 'openai':
      return openai(target, req);
    case 'gemini':
      return gemini(target, req);
    case 'ollama':
      return ollama(target, req);
  }
}

async function anthropic(t: AiTarget, req: CompletionRequest): Promise<Completion> {
  if (!t.apiKey) throw new AiProviderError('config', 'anthropic needs an API key');
  const client = new Anthropic({
    apiKey: t.apiKey,
    ...(t.baseUrl ? { baseURL: t.baseUrl } : {}),
    timeout: req.timeoutMs,
    maxRetries: req.retries ?? 0,
  });
  let response: any;
  try {
    response = await client.beta.messages.create(
      {
        model: t.model,
        max_tokens: req.maxTokens,
        // Short classifications and lookups: low effort is enough, and cheaper.
        output_config: { effort: 'low' },
        // On a policy decline the API re-runs the request on its fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: req.system,
        messages: [
          {
            role: 'user',
            content: req.png
              ? [
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/png',
                      data: req.png.toString('base64'),
                    },
                  },
                  { type: 'text', text: req.text },
                ]
              : req.text,
          },
        ],
      } as any,
      req.signal ? { signal: req.signal } : undefined,
    );
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      throw new AiProviderError('rate_limited', 'anthropic is rate limiting this lab', 429);
    }
    if (err instanceof Anthropic.APIError) {
      const hint =
        err.status === 401
          ? ' (check the API key)'
          : err.status === 404
            ? ' (check the model name)'
            : '';
      throw new AiProviderError(
        'http',
        `anthropic answered ${err.status ?? 'an error'}${hint}`,
        err.status ?? null,
      );
    }
    throw new AiProviderError('unreachable', 'anthropic could not be reached');
  }
  if (response?.stop_reason === 'refusal') {
    throw new AiProviderError('declined', 'anthropic declined to answer');
  }
  return {
    text: (response?.content ?? [])
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('\n')
      .trim(),
  };
}

async function openai(t: AiTarget, req: CompletionRequest): Promise<Completion> {
  const base = trimBase(t.baseUrl || PROVIDER_INFO.openai.baseUrl.default);
  const official = new URL(base).hostname === 'api.openai.com';
  if (official && !t.apiKey) throw new AiProviderError('config', 'openai needs an API key');
  const user: any = req.png
    ? [
        { type: 'text', text: req.text },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${req.png.toString('base64')}` },
        },
      ]
    : req.text;
  let answer: any;
  try {
    answer = await postJson({
      url: `${base}/chat/completions`,
      headers: t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {},
      body: {
        model: t.model,
        // OpenAI's newer models refuse `max_tokens`; most compatible servers only know it.
        [official ? 'max_completion_tokens' : 'max_tokens']: req.maxTokens,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: user },
        ],
      },
      timeoutMs: req.timeoutMs,
      allowPrivate: t.allowPrivate,
      signal: req.signal,
    });
  } catch (err) {
    throw fromHttp(err, 'openai');
  }
  const choice = answer?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') {
    throw new AiProviderError('declined', 'openai declined to answer');
  }
  const content = choice?.message?.content;
  const text = Array.isArray(content)
    ? content.map((p: any) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('\n')
    : typeof content === 'string'
      ? content
      : '';
  return { text: text.trim() };
}

async function gemini(t: AiTarget, req: CompletionRequest): Promise<Completion> {
  if (!t.apiKey) throw new AiProviderError('config', 'gemini needs an API key');
  const base = trimBase(t.baseUrl || PROVIDER_INFO.gemini.baseUrl.default);
  let answer: any;
  try {
    answer = await postJson({
      // The key goes in a header, never the URL, so no log of a URL can hold it.
      url: `${base}/v1beta/models/${encodeURIComponent(t.model)}:generateContent`,
      headers: { 'x-goog-api-key': t.apiKey },
      body: {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: req.text },
              ...(req.png
                ? [{ inlineData: { mimeType: 'image/png', data: req.png.toString('base64') } }]
                : []),
            ],
          },
        ],
        generationConfig: { maxOutputTokens: req.maxTokens },
      },
      timeoutMs: req.timeoutMs,
      allowPrivate: t.allowPrivate,
      signal: req.signal,
    });
  } catch (err) {
    throw fromHttp(err, 'gemini');
  }
  if (answer?.promptFeedback?.blockReason) {
    throw new AiProviderError('declined', 'gemini declined to answer');
  }
  const parts: any[] = answer?.candidates?.[0]?.content?.parts ?? [];
  return {
    text: parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
      .trim(),
  };
}

async function ollama(t: AiTarget, req: CompletionRequest): Promise<Completion> {
  const base = trimBase(t.baseUrl || PROVIDER_INFO.ollama.baseUrl.default);
  let answer: any;
  try {
    answer = await postJson({
      url: `${base}/api/chat`,
      // Ollama has no keys of its own; one is only sent when a proxy in front asks for it.
      headers: t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {},
      body: {
        model: t.model,
        stream: false,
        options: { num_predict: req.maxTokens },
        messages: [
          { role: 'system', content: req.system },
          {
            role: 'user',
            content: req.text,
            ...(req.png ? { images: [req.png.toString('base64')] } : {}),
          },
        ],
      },
      timeoutMs: req.timeoutMs,
      allowPrivate: t.allowPrivate,
      signal: req.signal,
    });
  } catch (err) {
    throw fromHttp(err, 'ollama');
  }
  const text = answer?.message?.content;
  return { text: typeof text === 'string' ? text.trim() : '' };
}

/** Why a base URL can't be saved for a provider, or null. */
export function baseUrlProblemFor(
  provider: AiProviderName,
  url: string,
  allowPrivate: boolean,
): string | null {
  if (!PROVIDER_INFO[provider].baseUrl.allowed) {
    return `${PROVIDER_INFO[provider].name} always uses its own address`;
  }
  return baseUrlProblem(url, allowPrivate);
}
