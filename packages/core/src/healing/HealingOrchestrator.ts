import { createLogger, ScopedLogger } from '../logger';
import { FuzzyXmlHealingProvider } from './FuzzyXmlHealingProvider';
import { HealedElement, HealingContext, HealingTier } from './types';
import { OcrHealingProvider } from './OcrHealingProvider';
import { VisualAiHealingProvider } from './VisualAiHealingProvider';
import { LlmHealingProvider } from './LlmHealingProvider';
import { HealEtalonService } from './HealEtalonService';

/**
 * Request passed to the orchestrator for a single healing attempt.
 * Minimal shape — full definition will live in Task 12 (types.ts).
 */
export interface HealingRequest {
  sessionId: string;
  selector: string;
  strategy?: string;
  driver?: any;
  pageSource?: string;
  screenshotBase64?: string;
}

/**
 * Per-tier result. `healed:true` short-circuits further tiers.
 */
export interface HealingTierResult {
  healed: boolean;
  tier?: HealingTier | number;
  element?: HealedElement | Record<string, unknown>;
  recommendedSelector?: string;
  confidence?: number;
  message?: string;
}

/**
 * 5-tier self-healing orchestrator.
 *
 * Tiers (in escalation order):
 *   1. Native retry (same selector)
 *   2. Fuzzy XML match against Etalon signatures
 *   3. Local OCR (Tesseract.js)
 *   4. Visual AI (screenshot analysis)
 *   5. LLM deep reasoning
 *
 * All providers are constructor-injectable for testability. A zero-arg
 * construction yields safe in-memory / noop defaults so unit tests can stub
 * individual tiers via `(orchestrator as any).tryXxx`.
 */
export class HealingOrchestrator {
  private logger: ScopedLogger = createLogger('HealingOrchestrator');

  constructor(
    private etalonService: HealEtalonService = new HealEtalonService(),
    private fuzzyProvider: FuzzyXmlHealingProvider = new FuzzyXmlHealingProvider(
      new HealEtalonService(),
    ),
    private ocrProvider: OcrHealingProvider = new OcrHealingProvider(),
    private visualAiProvider: VisualAiHealingProvider = new VisualAiHealingProvider(),
    private llmProvider: LlmHealingProvider = new LlmHealingProvider(),
  ) {}

  /**
   * Run tiers 1 → 5 in order and return the first successful result, or
   * `{ healed: false }` if every tier fails.
   */
  async heal(request: HealingRequest): Promise<HealingTierResult> {
    this.logger.info(
      `Self-Healing triggered for session ${request.sessionId}. Broken locator: ${request.strategy ?? '?'}=${request.selector}`,
    );

    const tiers: Array<(req: HealingRequest) => Promise<HealingTierResult>> = [
      (r) => this.tryNative(r),
      (r) => this.tryFuzzyXml(r),
      (r) => this.tryOcr(r),
      (r) => this.tryVisualAi(r),
      (r) => this.tryLlm(r),
    ];

    for (const runTier of tiers) {
      try {
        const result = await runTier(request);
        if (result && result.healed) {
          return result;
        }
      } catch (err: any) {
        this.logger.error(`Healing tier failed: ${err?.message ?? err}`);
      }
    }

    this.logger.warn(`All healing tiers failed for selector: ${request.selector}`);
    return { healed: false };
  }

  // ----- Tier 1: Native retry -----
  private async tryNative(request: HealingRequest): Promise<HealingTierResult> {
    if (!request.driver || !request.strategy) {
      return { healed: false };
    }
    try {
      const element = await request.driver.findElement(request.strategy, request.selector);
      const elementId = element?.ELEMENT || element?.['element-6066-11e4-a52e-4f735466cecf'];
      if (elementId) {
        return {
          healed: true,
          tier: HealingTier.TIER_1_NATIVE,
          element: { id: elementId, recommendedSelector: request.selector },
          recommendedSelector: request.selector,
          confidence: 1.0,
        };
      }
    } catch {
      // fall through
    }
    return { healed: false };
  }

  // ----- Tier 2: Fuzzy XML -----
  private async tryFuzzyXml(request: HealingRequest): Promise<HealingTierResult> {
    const ctx = this.toContext(request);
    const result = await this.fuzzyProvider.heal(ctx);
    return this.wrap(result, HealingTier.TIER_2_FUZZY_XML);
  }

  // ----- Tier 3: OCR -----
  private async tryOcr(request: HealingRequest): Promise<HealingTierResult> {
    const ctx = this.toContext(request);
    const result = await this.ocrProvider.heal(ctx);
    return this.wrap(result, HealingTier.TIER_3_LOCAL_OCR);
  }

  // ----- Tier 4: Visual AI -----
  private async tryVisualAi(request: HealingRequest): Promise<HealingTierResult> {
    const ctx = this.toContext(request);
    const result = await this.visualAiProvider.heal(ctx);
    return this.wrap(result, HealingTier.TIER_4_VISUAL_AI);
  }

  // ----- Tier 5: LLM -----
  private async tryLlm(request: HealingRequest): Promise<HealingTierResult> {
    const ctx = this.toContext(request);
    const result = await this.llmProvider.heal(ctx);
    return this.wrap(result, HealingTier.TIER_5_LLM_REASONING);
  }

  private toContext(request: HealingRequest): HealingContext {
    return {
      sessionId: request.sessionId,
      driver: request.driver,
      strategy: request.strategy ?? 'xpath',
      selector: request.selector,
      pageSource: request.pageSource,
      screenshotBase64: request.screenshotBase64,
    };
  }

  private wrap(result: HealedElement | null, tier: HealingTier): HealingTierResult {
    if (!result) return { healed: false };
    return {
      healed: true,
      tier,
      element: result,
      recommendedSelector: result.recommendedSelector,
      confidence: result.confidence,
      message: result.message,
    };
  }
}
