import { createLogger } from '@xenon/core';
import type { AiService } from '@xenon/core';

const log = createLogger('VisionAssertion');

/**
 * Uses the configured AI service to evaluate a natural-language assertion
 * against the current screenshot. Returns `{ result, message }`.
 *
 * Example: `assertState(driver, "the login screen is visible")`.
 */
export class VisionAssertionService {
  private readonly aiService: AiService | null;

  constructor(deps: { aiService?: AiService | null } = {}) {
    this.aiService = deps.aiService ?? null;
  }

  async assertState(
    driver: { getScreenshot: () => Promise<string> },
    instruction: string,
  ): Promise<{ result: boolean; message: string }> {
    if (!this.aiService || !this.aiService.isEnabled?.()) {
      return { result: false, message: 'AI service not configured; visual assertion unavailable.' };
    }

    try {
      const screenshot = await driver.getScreenshot();
      const prompt =
        `You are a visual testing quality agent. ` +
        `Verify if the condition is true for the screenshot. ` +
        `Condition: "${instruction}". ` +
        `Respond ONLY as JSON: {"result": boolean, "message": "short explanation"}.`;

      const raw = await this.aiService.generateText(prompt, screenshot);
      const parsed = extractJson(raw);
      if (parsed && typeof parsed.result === 'boolean') {
        return {
          result: parsed.result,
          message: typeof parsed.message === 'string' ? parsed.message : '',
        };
      }
      return { result: false, message: `Could not parse AI response: ${raw?.slice(0, 200) ?? ''}` };
    } catch (err: any) {
      log.warn(`Visual assertion failed: ${err.message}`);
      return { result: false, message: `Error: ${err.message}` };
    }
  }
}

function extractJson(text: string): any | null {
  if (!text) return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}
