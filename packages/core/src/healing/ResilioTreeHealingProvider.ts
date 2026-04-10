import { HealingProvider, HealingTier, HealedElement, HealingContext } from './types';
import { createLogger } from '../logger';
import { HealedLocatorGenerator } from './HealedLocatorGenerator';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Path, PathFinder, JSDOMParser, LCSPathDistance, HeuristicNodeDistance } = require('resiliotree');

/**
 * Minimal duck-typed interface for the etalon service dependency.
 * Matches the shape expected by tests and the real HealEtalonService.
 */
export interface IHealEtalonService {
  getSignature(selector: string): Promise<{ path?: any } | null>;
}

export class ResilioTreeHealingProvider implements HealingProvider {
  name = 'ResilioTree Provider';
  tier = HealingTier.TIER_1_RECOVERY;
  private logger = createLogger('ResilioTreeHealing');

  constructor(
    private etalonService: IHealEtalonService,
    private generator: HealedLocatorGenerator,
  ) {}

  async heal(context: HealingContext): Promise<HealedElement | null> {
    if (!context.pageSource) {
      this.logger.debug('No page source available for ResilioTree healing');
      return null;
    }

    try {
      const signature = await this.etalonService.getSignature(context.selector);
      if (!signature || !signature.path) {
        this.logger.debug(`No ResilioTree path found for selector: ${context.selector}`);
        return null;
      }

      this.logger.info(`Attempting robust ResilioTree recovery for: ${context.selector}`);

      const parser = new JSDOMParser();
      const targetRoot = parser.parse(context.pageSource);
      const savedPath = Path.fromJSON(signature.path);

      const pathDistance = new LCSPathDistance();
      const nodeDistance = new HeuristicNodeDistance();
      const pathFinder = new PathFinder(pathDistance, nodeDistance);
      const nearestNode = pathFinder.findNearest(savedPath, targetRoot);

      if (nearestNode) {
        const candidateLocators = this.generator.generate(nearestNode);
        const recommendedXpath = candidateLocators[0] || this.generateXpath(nearestNode);
        this.logger.info(`ResilioTree suggested recovery XPath: ${recommendedXpath}`);

        try {
          const healedElement = await context.driver.findElement('xpath', recommendedXpath);
          if (healedElement) {
            return {
              id: healedElement.ELEMENT || healedElement['element-6066-11e4-a52e-4f735466cecf'],
              originalSelector: context.selector,
              recommendedSelector: recommendedXpath,
              candidateSelectors: candidateLocators,
              confidence: 0.9,
              tier: this.tier,
              node: nearestNode,
              message: `Recovered via ResilioTree path matching. New XPath: ${recommendedXpath}`,
            };
          }
        } catch (e) {
          this.logger.debug(`Driver failed to find element: ${recommendedXpath}`);
        }
      }
    } catch (err: any) {
      this.logger.error(`Error during ResilioTree healing: ${err.message}`);
    }

    return null;
  }

  private generateXpath(node: any): string {
    const parts: string[] = [];
    let curr: any = node;
    while (curr) {
      const tag = (curr.tag || '').toLowerCase();
      if (tag !== 'html' && tag !== 'body') {
        const index = (curr.index ?? 0) + 1;
        parts.unshift(`${curr.tag}[${index}]`);
      }
      curr = curr.parent;
    }
    return `/${parts.join('/')}`;
  }
}
