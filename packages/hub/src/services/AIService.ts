import { createLogger } from '@xenon/core';

const log = createLogger('AIService');

export interface AnalysisContext {
  sessionId: string;
  failureReason: string;
  commandLogs: any[];
  deviceLogs: string[];
  screenshotPath?: string;
}

export interface AIServiceConfig {
  aiProvider?: string;
  aiModel?: string;
  aiBaseUrl?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
}

/**
 * Minimal AIService stub — returns disabled in all cases.
 * TODO(P1-Task9b): Replace with full multi-provider LLM implementation
 * (Gemini/OpenAI/Anthropic/Ollama) when wiring the real healing AI service.
 */
export class AIService {
  constructor(_config: AIServiceConfig = {}) {
    log.debug('AIService stub initialized (disabled)');
  }

  isEnabled(): boolean {
    return false;
  }

  async analyzeFailure(_context: AnalysisContext): Promise<string | null> {
    return null;
  }
}
