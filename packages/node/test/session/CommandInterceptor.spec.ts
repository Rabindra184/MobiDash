import { expect }              from 'chai';
import * as sinon              from 'sinon';
import { CommandInterceptor }  from '../../src/session/CommandInterceptor';

describe('CommandInterceptor', () => {
  let interceptor: CommandInterceptor;
  let healStub: sinon.SinonStub;
  let hubSendStub: sinon.SinonStub;
  let aiServiceStub: any;

  beforeEach(() => {
    healStub = sinon.stub().resolves(null);
    hubSendStub = sinon.stub();
    aiServiceStub = {
      smartTap: sinon.stub().resolves({ clicked: true, message: 'ok' }),
      visualTap: sinon.stub().resolves({ clicked: true, message: 'ok' }),
      analyzeScreen: sinon.stub().resolves({ text: 'hello' }),
      uiInventory: sinon.stub().resolves([]),
      assertVisualState: sinon.stub().resolves({ result: true, message: 'ok' }),
    };

    interceptor = new CommandInterceptor({
      orchestrator: { attemptHealing: healStub } as any,
      aiCommandService: aiServiceStub,
      hubClient: { send: hubSendStub, isConnected: () => true } as any,
      enableSelfHealing: true,
    });
  });

  afterEach(() => sinon.restore());

  it('should pass through ignored commands without interception', async () => {
    const next = sinon.stub().resolves('screenshot-data');
    const result = await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'getScreenshot',
      [],
    );
    expect(next.calledOnce).to.be.true;
    expect(result).to.equal('screenshot-data');
  });

  it('should pass through createSession without healing', async () => {
    const next = sinon.stub().resolves({ sessionId: 'sess-1' });
    const result = await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'createSession',
      [],
    );
    expect(next.calledOnce).to.be.true;
    expect(healStub.called).to.be.false;
  });

  it('should route xe:smartTap to AICommandService', async () => {
    const next = sinon.stub();
    const result = await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'execute',
      ['xe:smartTap', [{ text: 'Login' }]],
    );
    expect(aiServiceStub.smartTap.calledOnce).to.be.true;
    expect(next.called).to.be.false;
  });

  it('should route xe:analyzeScreen to AICommandService', async () => {
    const next = sinon.stub();
    await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'execute',
      ['xe:analyzeScreen', []],
    );
    expect(aiServiceStub.analyzeScreen.calledOnce).to.be.true;
  });

  it('should route xe:uiInventory to AICommandService', async () => {
    const next = sinon.stub();
    await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'execute',
      ['xe:uiInventory', [{}]],
    );
    expect(aiServiceStub.uiInventory.calledOnce).to.be.true;
  });

  it('should route xe:visualTap to AICommandService', async () => {
    const next = sinon.stub();
    await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'execute',
      ['xe:visualTap', [{ icon: 'search' }]],
    );
    expect(aiServiceStub.visualTap.calledOnce).to.be.true;
  });

  it('should route xe:assertVisualState to AICommandService', async () => {
    const next = sinon.stub();
    await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'execute',
      ['xe:assertVisualState', [{ instruction: 'check header' }]],
    );
    expect(aiServiceStub.assertVisualState.calledOnce).to.be.true;
  });

  it('should attempt healing on NoSuchElementError for findElement', async () => {
    const error = new Error('NoSuchElement');
    error.name = 'NoSuchElementError';
    const next = sinon.stub().rejects(error);

    healStub.resolves({
      id: 'healed-el-1',
      confidence: 0.92,
      recommendedSelector: '#new-btn',
      tier: 1,
    });

    const result = await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'findElement',
      ['css selector', '#old-btn'],
    );
    expect(healStub.calledOnce).to.be.true;
    expect(result).to.have.property('ELEMENT', 'healed-el-1');
    expect(result).to.have.property('element-6066-11e4-a52e-4f735466cecf', 'healed-el-1');
  });

  it('should re-throw non-element errors without healing', async () => {
    const error = new Error('Session not found');
    const next = sinon.stub().rejects(error);

    try {
      await interceptor.handle(
        next,
        { sessionId: 'sess-1' },
        'findElement',
        ['css selector', '#btn'],
      );
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.equal('Session not found');
      expect(healStub.called).to.be.false;
    }
  });

  it('should route -custom:ai-text strategy to OmniVision proactive search', async () => {
    const omniService = {
      findByText: sinon.stub().resolves([{
        id: 'omni_ocr_1', text: 'Login', rect: { x: 10, y: 20, width: 80, height: 30 }, confidence: 0.95,
      }]),
    };
    const interceptorWithOmni = new CommandInterceptor({
      orchestrator: { attemptHealing: healStub } as any,
      aiCommandService: aiServiceStub,
      hubClient: { send: hubSendStub, isConnected: () => true } as any,
      enableSelfHealing: true,
      omniVisionService: omniService as any,
    });

    const next = sinon.stub();
    const result = await interceptorWithOmni.handle(
      next,
      { sessionId: 'sess-1' },
      'findElement',
      ['-custom:ai-text', 'Login'],
    );
    expect(omniService.findByText.calledOnce).to.be.true;
    expect(result).to.have.property('ELEMENT', 'omni_ocr_1');
    expect(next.called).to.be.false;
  });

  it('should handle virtual element click command', async () => {
    const performActions = sinon.stub().resolves();
    const omniService = {
      getVirtualElement: sinon.stub().returns({
        id: 'omni_ocr_1',
        rect: { x: 100, y: 200, width: 50, height: 30 },
        text: 'Submit',
        confidence: 0.9,
      }),
    };
    const interceptorWithOmni = new CommandInterceptor({
      orchestrator: { attemptHealing: healStub } as any,
      aiCommandService: aiServiceStub,
      hubClient: { send: hubSendStub, isConnected: () => true } as any,
      enableSelfHealing: true,
      omniVisionService: omniService as any,
    });

    const next = sinon.stub();
    const result = await interceptorWithOmni.handle(
      next,
      { sessionId: 'sess-1', performActions },
      'click',
      ['omni_ocr_1'],
    );
    expect(performActions.calledOnce).to.be.true;
    expect(next.called).to.be.false;
  });

  it('should emit healing event to Hub when healing succeeds', async () => {
    const error = new Error('NoSuchElement');
    error.name = 'NoSuchElementError';
    const next = sinon.stub().rejects(error);

    healStub.resolves({
      id: 'healed-el-1',
      confidence: 0.88,
      recommendedSelector: '#healed',
      tier: 2,
      message: 'Healed via attribute matching',
    });

    await interceptor.handle(
      next,
      { sessionId: 'sess-1' },
      'findElement',
      ['css selector', '#broken'],
    );

    expect(hubSendStub.called).to.be.true;
    const [event, payload] = hubSendStub.firstCall.args;
    expect(event).to.equal('node:healing');
    expect(payload.originalSelector).to.equal('#broken');
    expect(payload.healedSelector).to.equal('#healed');
    expect(payload.confidence).to.equal(0.88);
    expect(payload.tier).to.equal(2);
  });
});
