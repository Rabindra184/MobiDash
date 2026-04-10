import { createLogger, ScopedLogger } from '../logger';
import {
  HealedElement,
  HealingContext,
  HealingProvider,
  HealingTier,
} from './FuzzyXmlHealingProvider';
import { IAiService } from './VisualAiHealingProvider';

class NoopAiService implements IAiService {
  isEnabled(): boolean {
    return false;
  }
  async visualFind(): Promise<null> {
    return null;
  }
  async healLocator(): Promise<null> {
    return null;
  }
}

export class LlmHealingProvider implements HealingProvider {
  name = 'LLM Reasoning Provider';
  tier: HealingTier = HealingTier.TIER_5_LLM_REASONING;
  private logger: ScopedLogger = createLogger('LlmHealing');

  // TODO(Task 10+): Real AIService will be injected (Gemini/OpenAI/Claude).
  constructor(private aiService: IAiService = new NoopAiService()) {}

  async heal(context: HealingContext): Promise<HealedElement | null> {
    if (!context.pageSource) {
      this.logger.debug('No page source available for LLM reasoning');
      return null;
    }

    if (!this.aiService.isEnabled()) {
      this.logger.debug('AI service not enabled, skipping LLM healing');
      return null;
    }

    try {
      this.logger.info(`Attempting Deep LLM healing for locator: "${context.selector}"`);

      const healingResult = await this.aiService.healLocator({
        selector: context.selector,
        strategy: context.strategy,
        xml: context.pageSource,
        screenshotBase64: context.screenshotBase64,
      });

      if (healingResult && healingResult.recommendedXpath) {
        this.logger.info(`LLM found healing path: ${healingResult.recommendedXpath}`);

        try {
          const element = await context.driver.findElement('xpath', healingResult.recommendedXpath);
          return {
            id: element.ELEMENT || element['element-6066-11e4-a52e-4f735466cecf'],
            tier: this.tier,
            confidence: 0.95,
            originalSelector: context.selector,
            recommendedSelector: healingResult.recommendedXpath,
            message: `Found alternative element via Deep AI Reasoning: ${healingResult.reason ?? ''}`,
          };
        } catch (err) {
          this.logger.error('LLM recommended path failed to resolve on device');
        }
      }
    } catch (err: any) {
      if (err.message?.includes('unavailable') || err.message?.includes('404')) {
        this.logger.debug(`LLM healing skipped: ${err.message}`);
      } else {
        this.logger.warn(`Error during LLM healing: ${err.message}`);
      }
    }

    return null;
  }
}
