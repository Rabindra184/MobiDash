import { createLogger } from '../logger';
import type { IAiService } from '../healing/VisualAiHealingProvider';

const log = createLogger('AiService');

export type AiProvider = 'anthropic' | 'gemini' | 'openai' | 'none';

export interface AiServiceConfig {
  provider: AiProvider;
  apiKey?: string;
  model?: string;
  visionModel?: string; // Override for vision tasks if different from text model
  timeoutMs?: number;
}

interface LLMCallable {
  describe(): string;
  generateText(prompt: string, imageBase64?: string): Promise<string>;
}

const DEFAULT_MODELS: Record<AiProvider, string> = {
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.0-flash-exp',
  openai: 'gpt-4o',
  none: '',
};

const VISUAL_FIND_PROMPT = (description: string) =>
  `
You are a computer-use assistant analyzing a mobile app screenshot.
The user needs to interact with: ${description}

Look at the attached screenshot and respond ONLY with JSON in this format:
{"x": <number>, "y": <number>, "found": true}

If the element is not visible, respond:
{"found": false}

Coordinates should be relative to the screenshot (top-left origin). Do not include any text before or after the JSON.
`.trim();

const HEAL_LOCATOR_PROMPT = (selector: string, strategy: string, xml: string) =>
  `
You are an expert in mobile UI automation. A test is trying to find an element but failing.

Broken selector: ${selector}
Strategy: ${strategy}

Current page XML source (truncated):
${xml.slice(0, 8000)}

Analyze the XML and suggest a working XPath that would locate the intended element.
Respond ONLY with JSON:
{"recommendedXpath": "<xpath>", "reason": "<short explanation>"}

If no suitable replacement exists, respond:
{"recommendedXpath": null, "reason": "<why>"}
`.trim();

export class AiService implements IAiService {
  private provider: LLMCallable | null = null;
  private config: AiServiceConfig;

  constructor(config: AiServiceConfig) {
    this.config = config;
    this.initProvider();
  }

  private initProvider(): void {
    if (this.config.provider === 'none' || !this.config.apiKey) {
      log.debug(`AiService disabled (provider=${this.config.provider})`);
      return;
    }

    try {
      switch (this.config.provider) {
        case 'anthropic':
          this.provider = this.createAnthropicProvider();
          break;
        case 'gemini':
          this.provider = this.createGeminiProvider();
          break;
        case 'openai':
          this.provider = this.createOpenAIProvider();
          break;
      }
      if (this.provider) {
        log.info(`AiService initialized: ${this.provider.describe()}`);
      }
    } catch (err: any) {
      log.warn(`Failed to initialize AI provider ${this.config.provider}: ${err.message}`);
      this.provider = null;
    }
  }

  private createAnthropicProvider(): LLMCallable {
    const Anthropic = require('@anthropic-ai/sdk').default;
    const client = new Anthropic({ apiKey: this.config.apiKey });
    const model = this.config.model ?? DEFAULT_MODELS.anthropic;
    return {
      describe: () => `Anthropic ${model}`,
      generateText: async (prompt, imageBase64) => {
        const content: any[] = [{ type: 'text', text: prompt }];
        if (imageBase64) {
          content.unshift({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: imageBase64 },
          });
        }
        const resp = await client.messages.create({
          model,
          max_tokens: 1024,
          messages: [{ role: 'user', content }],
        });
        const block = resp.content?.[0];
        return (block && block.type === 'text' ? block.text : '') || '';
      },
    };
  }

  private createGeminiProvider(): LLMCallable {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(this.config.apiKey);
    const modelName = this.config.model ?? DEFAULT_MODELS.gemini;
    return {
      describe: () => `Gemini ${modelName}`,
      generateText: async (prompt, imageBase64) => {
        const model = genAI.getGenerativeModel({ model: modelName });
        const parts: any[] = [{ text: prompt }];
        if (imageBase64) {
          parts.push({
            inlineData: { mimeType: 'image/png', data: imageBase64 },
          });
        }
        const result = await model.generateContent({ contents: [{ role: 'user', parts }] });
        return result.response.text() || '';
      },
    };
  }

  private createOpenAIProvider(): LLMCallable {
    const OpenAI = require('openai').default ?? require('openai');
    const client = new OpenAI({ apiKey: this.config.apiKey });
    const model = this.config.model ?? DEFAULT_MODELS.openai;
    return {
      describe: () => `OpenAI ${model}`,
      generateText: async (prompt, imageBase64) => {
        const content: any[] = [{ type: 'text', text: prompt }];
        if (imageBase64) {
          content.push({
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${imageBase64}` },
          });
        }
        const resp = await client.chat.completions.create({
          model,
          messages: [{ role: 'user', content }],
          max_tokens: 1024,
        });
        return resp.choices?.[0]?.message?.content || '';
      },
    };
  }

  isEnabled(): boolean {
    return this.provider !== null;
  }

  /**
   * Generic text generation. Returns empty string when no provider configured.
   * Use higher-level helpers (`visualFind`, `healLocator`) when they fit.
   */
  async generateText(prompt: string, imageBase64?: string): Promise<string> {
    if (!this.provider) return '';
    try {
      return await this.withTimeout(this.provider.generateText(prompt, imageBase64));
    } catch (err: any) {
      log.warn(`generateText failed: ${err.message}`);
      return '';
    }
  }

  async visualFind(
    screenshotBase64: string,
    description: string,
  ): Promise<{ x: number; y: number } | null> {
    if (!this.provider) return null;
    try {
      const raw = await this.withTimeout(
        this.provider.generateText(VISUAL_FIND_PROMPT(description), screenshotBase64),
      );
      const parsed = this.parseJsonResponse(raw);
      if (
        parsed &&
        parsed.found !== false &&
        typeof parsed.x === 'number' &&
        typeof parsed.y === 'number'
      ) {
        return { x: parsed.x, y: parsed.y };
      }
      return null;
    } catch (err: any) {
      log.warn(`visualFind failed: ${err.message}`);
      return null;
    }
  }

  async healLocator(input: {
    selector: string;
    strategy: string;
    xml: string;
    screenshotBase64?: string;
  }): Promise<{ recommendedXpath?: string; reason?: string } | null> {
    if (!this.provider) return null;
    try {
      const prompt = HEAL_LOCATOR_PROMPT(input.selector, input.strategy, input.xml);
      const raw = await this.withTimeout(
        this.provider.generateText(prompt, input.screenshotBase64),
      );
      const parsed = this.parseJsonResponse(raw);
      if (parsed && parsed.recommendedXpath) {
        return { recommendedXpath: parsed.recommendedXpath, reason: parsed.reason };
      }
      return null;
    } catch (err: any) {
      log.warn(`healLocator failed: ${err.message}`);
      return null;
    }
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T> {
    const timeoutMs = this.config.timeoutMs ?? 30_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`AI call timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Parse a JSON response that may be wrapped in markdown code fences.
   * Returns null on parse error.
   */
  private parseJsonResponse(raw: string): any {
    if (!raw) return null;
    // Strip markdown code fences
    let cleaned = raw.trim();
    const fenceMatch = cleaned.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
    if (fenceMatch) cleaned = fenceMatch[1].trim();
    // Find first JSON object
    const jsonStart = cleaned.indexOf('{');
    const jsonEnd = cleaned.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd === -1 || jsonEnd <= jsonStart) return null;
    try {
      return JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1));
    } catch {
      return null;
    }
  }
}
