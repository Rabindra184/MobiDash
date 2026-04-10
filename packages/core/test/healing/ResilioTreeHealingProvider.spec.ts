import { expect } from 'chai';
import * as sinon from 'sinon';
import { ResilioTreeHealingProvider } from '../../src/healing/ResilioTreeHealingProvider';
import { HealedLocatorGenerator } from '../../src/healing/HealedLocatorGenerator';
import { HealingTier } from '../../src/healing/types';
import type { HealingContext } from '../../src/healing/types';

describe('ResilioTreeHealingProvider', () => {
  let provider: ResilioTreeHealingProvider;
  let mockEtalonService: any;
  let mockGenerator: HealedLocatorGenerator;

  beforeEach(() => {
    mockEtalonService = { getSignature: sinon.stub() };
    mockGenerator = new HealedLocatorGenerator();
    provider = new ResilioTreeHealingProvider(mockEtalonService, mockGenerator);
  });

  afterEach(() => sinon.restore());

  it('should have name "ResilioTree Provider"', () => {
    expect(provider.name).to.equal('ResilioTree Provider');
  });

  it('should be TIER_1_RECOVERY', () => {
    expect(provider.tier).to.equal(HealingTier.TIER_1_RECOVERY);
  });

  it('should return null when pageSource is not available', async () => {
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button',
    };
    expect(await provider.heal(context)).to.be.null;
  });

  it('should return null when no signature is found for the selector', async () => {
    mockEtalonService.getSignature.resolves(null);
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button[@id="missing"]',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    expect(await provider.heal(context)).to.be.null;
    expect(mockEtalonService.getSignature.calledOnceWith('//button[@id="missing"]')).to.be.true;
  });

  it('should return null when signature has no path', async () => {
    mockEtalonService.getSignature.resolves({ id: '1' });
    const context: HealingContext = {
      sessionId: 'sess-1', driver: {}, strategy: 'xpath', selector: '//button',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    expect(await provider.heal(context)).to.be.null;
  });

  it('should return null when ResilioTree throws an error', async () => {
    mockEtalonService.getSignature.rejects(new Error('ResilioTree parse error'));
    const context: HealingContext = {
      sessionId: 'sess-1', driver: {}, strategy: 'xpath', selector: '//button',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    expect(await provider.heal(context)).to.be.null;
  });
});
