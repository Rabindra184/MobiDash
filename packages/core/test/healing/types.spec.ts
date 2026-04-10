import { expect } from 'chai';
import {
  HealingTier,
  HealedElement,
  HealingContext,
  HealingProvider,
} from '../../src/healing/types';

describe('Healing Types', () => {
  describe('HealingTier enum', () => {
    it('should define TIER_1_RECOVERY as 0', () => {
      expect(HealingTier.TIER_1_RECOVERY).to.equal(0);
    });
    it('should define TIER_1_NATIVE as 1', () => {
      expect(HealingTier.TIER_1_NATIVE).to.equal(1);
    });
    it('should define TIER_2_FUZZY_XML as 2', () => {
      expect(HealingTier.TIER_2_FUZZY_XML).to.equal(2);
    });
    it('should define TIER_3_LOCAL_OCR as 3', () => {
      expect(HealingTier.TIER_3_LOCAL_OCR).to.equal(3);
    });
    it('should define TIER_4_VISUAL_AI as 4', () => {
      expect(HealingTier.TIER_4_VISUAL_AI).to.equal(4);
    });
    it('should define TIER_5_LLM_REASONING as 5', () => {
      expect(HealingTier.TIER_5_LLM_REASONING).to.equal(5);
    });
    it('should have exactly 6 tiers', () => {
      const numericKeys = Object.keys(HealingTier).filter((k) => !isNaN(Number(k)));
      expect(numericKeys).to.have.length(6);
    });
  });

  describe('HealedElement shape', () => {
    it('should accept a valid HealedElement with all fields', () => {
      const element: HealedElement = {
        id: 'elem-123',
        tier: HealingTier.TIER_2_FUZZY_XML,
        confidence: 0.85,
        originalSelector: '//button[@id="submit"]',
        recommendedSelector: '//button[@text="Submit"]',
        candidateSelectors: ['//button[@text="Submit"]', '//*[@content-desc="Submit"]'],
        message: 'Healed via fuzzy XML matching',
        rect: { x: 100, y: 200, width: 50, height: 30 },
        node: { tag: 'button' },
      };
      expect(element.id).to.equal('elem-123');
      expect(element.tier).to.equal(HealingTier.TIER_2_FUZZY_XML);
      expect(element.confidence).to.equal(0.85);
      expect(element.candidateSelectors).to.have.length(2);
      expect(element.rect).to.deep.equal({ x: 100, y: 200, width: 50, height: 30 });
    });
    it('should accept a minimal HealedElement without optional fields', () => {
      const element: HealedElement = {
        id: 'elem-456',
        tier: HealingTier.TIER_1_NATIVE,
        confidence: 1.0,
        originalSelector: '#btn',
        recommendedSelector: '#btn',
      };
      expect(element.candidateSelectors).to.be.undefined;
      expect(element.message).to.be.undefined;
      expect(element.rect).to.be.undefined;
      expect(element.node).to.be.undefined;
    });
  });

  describe('HealingContext shape', () => {
    it('should accept a valid HealingContext', () => {
      const context: HealingContext = {
        sessionId: 'sess-1',
        driver: { findElement: () => {} },
        strategy: 'xpath',
        selector: '//button[@id="go"]',
        pageSource: '<hierarchy><button id="go"/></hierarchy>',
        screenshotBase64: 'iVBORw0KGgo=',
      };
      expect(context.sessionId).to.equal('sess-1');
      expect(context.strategy).to.equal('xpath');
      expect(context.pageSource).to.be.a('string');
    });
    it('should accept a minimal HealingContext without optional fields', () => {
      const context: HealingContext = {
        sessionId: 'sess-2',
        driver: {},
        strategy: 'id',
        selector: 'login_btn',
      };
      expect(context.pageSource).to.be.undefined;
      expect(context.screenshotBase64).to.be.undefined;
    });
  });

  describe('HealingProvider interface', () => {
    it('should accept a class implementing HealingProvider', async () => {
      const provider: HealingProvider = {
        name: 'TestProvider',
        tier: HealingTier.TIER_1_NATIVE,
        heal: async (_ctx: HealingContext) => null,
      };
      expect(provider.name).to.equal('TestProvider');
      expect(provider.tier).to.equal(HealingTier.TIER_1_NATIVE);
      const result = await provider.heal({
        sessionId: 's1',
        driver: {},
        strategy: 'xpath',
        selector: '//x',
      });
      expect(result).to.be.null;
    });
  });
});
