export enum HealingTier {
  TIER_1_RECOVERY = 0,
  TIER_1_NATIVE = 1,
  TIER_2_FUZZY_XML = 2,
  TIER_3_LOCAL_OCR = 3,
  TIER_4_VISUAL_AI = 4,
  TIER_5_LLM_REASONING = 5,
}

export interface HealedElement {
  id: string;
  tier: HealingTier;
  confidence: number;
  originalSelector: string;
  recommendedSelector: string;
  candidateSelectors?: string[];
  message?: string;
  rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  node?: any;
}

export interface HealingContext {
  sessionId: string;
  driver: any;
  strategy: string;
  selector: string;
  /** Eagerly-provided page XML. If absent, tiers that need it should call `getPageSource`. */
  pageSource?: string;
  /** Lazy XML source fetcher so tiers that don't need pageSource skip the cost. */
  getPageSource?: () => Promise<string>;
  screenshotBase64?: string;
}

export interface HealingProvider {
  name: string;
  tier: HealingTier;
  heal(context: HealingContext): Promise<HealedElement | null>;
}
