import { expect } from 'chai';
import * as sinon from 'sinon';
import { HealingOrchestrator } from '../../src/healing/HealingOrchestrator';

describe('HealingOrchestrator', () => {
  let orchestrator: HealingOrchestrator;

  beforeEach(() => {
    orchestrator = new HealingOrchestrator();
  });

  afterEach(() => sinon.restore());

  it('should instantiate without throwing', () => {
    expect(orchestrator).to.be.instanceOf(HealingOrchestrator);
  });

  it('should try tier 1 first (native retry)', async () => {
    const nativeStub = sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: true, tier: 1, element: {} });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(nativeStub.calledOnce).to.be.true;
    expect(result.healed).to.be.true;
    expect(result.tier).to.equal(1);
  });

  it('should escalate to tier 2 if tier 1 fails', async () => {
    sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: false });
    const fuzzyStub = sinon.stub(orchestrator as any, 'tryFuzzyXml').resolves({ healed: true, tier: 2, element: {} });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(fuzzyStub.calledOnce).to.be.true;
    expect(result.tier).to.equal(2);
  });

  it('should return healed: false if all tiers fail', async () => {
    sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryFuzzyXml').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryOcr').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryVisualAi').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryLlm').resolves({ healed: false });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(result.healed).to.be.false;
  });
});
