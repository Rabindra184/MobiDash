import { createLogger, AiService as CoreAiService } from '@xenon/core';
import type { AiProvider } from '@xenon/core';

const log = createLogger('AIService');

export interface CommandLogEntry {
  command?: string;
  title?: string;
  success?: boolean;
  response?: string;
}

export interface AnalysisContext {
  sessionId: string;
  failureReason: string;
  commandLogs: CommandLogEntry[];
  deviceLogs: string[];
  screenshotPath?: string;
}

export interface AIServiceConfig {
  aiProvider?: AiProvider;
  aiModel?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  timeoutMs?: number;
}

const FAILURE_ANALYSIS_PROMPT = (ctx: AnalysisContext) => {
  const cmdSummary = ctx.commandLogs
    .slice(-15)
    .map((c) => {
      const mark = c.success === false ? 'FAIL' : c.success === true ? 'OK' : '??';
      return `[${mark}] ${c.command ?? c.title ?? '?'} → ${c.response ?? '?'}`;
    })
    .join('\n');
  const deviceTail = ctx.deviceLogs.slice(-30).join('\n');

  return `
You are a test-automation failure analyst. Explain the likely root cause and one concrete remediation for this session failure.

Session: ${ctx.sessionId}
Failure reason: ${ctx.failureReason}

Recent commands (last 15):
${cmdSummary || '(none)'}

Device logs tail (last 30 lines):
${deviceTail || '(none)'}

Respond with a short paragraph (< 120 words). No JSON, no markdown.
`.trim();
};

/**
 * Hub-side AI service. Picks the first configured provider and delegates text
 * generation to `@xenon/core` AiService. Returns null from analyzeFailure
 * when no provider is configured, so FailureAnalysisService can skip cleanly.
 */
export class AIService {
  private readonly core: CoreAiService;
  private readonly enabled: boolean;

  constructor(config: AIServiceConfig = {}) {
    const { provider, apiKey } = resolveProviderAndKey(config);
    if (!provider || !apiKey) {
      this.core = new CoreAiService({ provider: 'none' });
      this.enabled = false;
      log.debug('AIService disabled — no provider/key configured');
      return;
    }
    this.core = new CoreAiService({
      provider,
      apiKey,
      model: config.aiModel,
      timeoutMs: config.timeoutMs,
    });
    this.enabled = this.core.isEnabled();
    log.info(`AIService initialized with provider ${provider}`);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async analyzeFailure(context: AnalysisContext): Promise<string | null> {
    if (!this.enabled) return null;
    const out = await this.core.generateText(FAILURE_ANALYSIS_PROMPT(context));
    return out.trim() || null;
  }
}

function resolveProviderAndKey(config: AIServiceConfig): {
  provider: AiProvider | null;
  apiKey: string | null;
} {
  const envKey = (name: string) => process.env[name] || null;

  // Explicit provider override
  if (config.aiProvider && config.aiProvider !== 'none') {
    const key =
      config.aiProvider === 'anthropic'
        ? (config.anthropicApiKey ?? envKey('ANTHROPIC_API_KEY'))
        : config.aiProvider === 'gemini'
          ? (config.geminiApiKey ?? envKey('GEMINI_API_KEY'))
          : config.aiProvider === 'openai'
            ? (config.openaiApiKey ?? envKey('OPENAI_API_KEY'))
            : null;
    return { provider: config.aiProvider, apiKey: key };
  }

  // Auto-pick: prefer Anthropic → Gemini → OpenAI
  const anthropicKey = config.anthropicApiKey ?? envKey('ANTHROPIC_API_KEY');
  if (anthropicKey) return { provider: 'anthropic', apiKey: anthropicKey };
  const geminiKey = config.geminiApiKey ?? envKey('GEMINI_API_KEY');
  if (geminiKey) return { provider: 'gemini', apiKey: geminiKey };
  const openaiKey = config.openaiApiKey ?? envKey('OPENAI_API_KEY');
  if (openaiKey) return { provider: 'openai', apiKey: openaiKey };

  return { provider: null, apiKey: null };
}
