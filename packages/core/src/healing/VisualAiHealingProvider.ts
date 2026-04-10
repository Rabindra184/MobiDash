import { createLogger, ScopedLogger } from '../logger';
import {
  HealedElement,
  HealingContext,
  HealingProvider,
  HealingTier,
} from './FuzzyXmlHealingProvider';

// TODO(Task 10+): Replace with real AIService port. Kept as a narrow interface
// so this provider can be constructed with a no-op default and swapped later.
export interface IAiService {
  isEnabled(): boolean;
  visualFind(screenshotBase64: string, description: string): Promise<{ x: number; y: number } | null>;
  healLocator(input: {
    selector: string;
    strategy: string;
    xml: string;
    screenshotBase64?: string;
  }): Promise<{ recommendedXpath?: string; reason?: string } | null>;
}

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

export class VisualAiHealingProvider implements HealingProvider {
  name = 'Visual AI Provider';
  tier: HealingTier = HealingTier.TIER_4_VISUAL_AI;
  private logger: ScopedLogger = createLogger('VisualAiHealing');

  constructor(private aiService: IAiService = new NoopAiService()) {}

  async heal(context: HealingContext): Promise<HealedElement | null> {
    if (!context.screenshotBase64) {
      this.logger.debug('No screenshot available for visual AI matching');
      return null;
    }

    if (!this.aiService.isEnabled()) {
      this.logger.debug('AI service not enabled, skipping Visual AI healing');
      return null;
    }

    try {
      const description = this.generateVisualDescription(context.selector);
      this.logger.info(`Attempting Visual AI find for: "${description}"`);

      const coordinates = await this.aiService.visualFind(context.screenshotBase64, description);

      if (coordinates && typeof coordinates.x === 'number' && typeof coordinates.y === 'number') {
        this.logger.info(`Visual AI found element at (${coordinates.x}, ${coordinates.y})`);

        return {
          id: `healed_visual_${Date.now()}`,
          tier: this.tier,
          confidence: 0.8,
          originalSelector: context.selector,
          recommendedSelector: `visual:description="${description}"`,
          message: `Found element visually via AI Vision (${description})`,
          rect: {
            x: coordinates.x - 20,
            y: coordinates.y - 20,
            width: 40,
            height: 40,
          },
        };
      }
    } catch (err: any) {
      if (err.message?.includes('unavailable') || err.message?.includes('404')) {
        this.logger.debug(`Visual AI healing skipped: ${err.message}`);
      } else {
        this.logger.warn(`Error during Visual AI healing: ${err.message}`);
      }
    }

    return null;
  }

  private generateVisualDescription(selector: string): string {
    const textMatch =
      selector.match(/text=['"]([^'"]+)['"]/i) ||
      selector.match(/label=['"]([^'"]+)['"]/i) ||
      selector.match(/name=['"]([^'"]+)['"]/i) ||
      selector.match(/content-desc=['"]([^'"]+)['"]/i);
    if (textMatch) {
      return `the element with text "${textMatch[1]}"`;
    }

    const idMatch =
      selector.match(/id=['"]([^'"]+)['"]/i) || selector.match(/resource-id=['"]([^'"]+)['"]/i);
    if (idMatch) {
      return `the element with ID or identifier "${idMatch[1]}"`;
    }

    return `the element described by the locator "${selector}"`;
  }
}
