import { expect }           from 'chai';
import * as sinon           from 'sinon';
import { AICommandService } from '../../src/session/AICommandService';

describe('AICommandService', () => {
  let service: AICommandService;
  let omniServiceStub: any;

  beforeEach(() => {
    omniServiceStub = {
      analyzeScreen: sinon.stub().resolves({ text: 'Welcome', words: [] }),
      findByText: sinon.stub().resolves([]),
      findByIcon: sinon.stub().resolves(null),
      omniClickByText: sinon.stub().resolves({ clicked: true, message: 'ok' }),
      omniClickByIcon: sinon.stub().resolves({ clicked: true, message: 'ok' }),
      exportUiLensMetadata: sinon.stub().resolves([]),
    };

    service = new AICommandService({
      orchestrator: {} as any,
      omniVisionService: omniServiceStub,
    });
  });

  afterEach(() => sinon.restore());

  it('should route smartTap with text to omniClickByText', async () => {
    const driver = { sessionId: 'sess-1' };
    await service.smartTap(driver, { text: 'Login' });
    expect(omniServiceStub.omniClickByText.calledOnce).to.be.true;
    expect(omniServiceStub.omniClickByText.firstCall.args[1].text).to.equal('Login');
  });

  it('should route smartTap with icon to omniClickByIcon', async () => {
    const driver = { sessionId: 'sess-1' };
    await service.smartTap(driver, { icon: 'search magnifier' });
    expect(omniServiceStub.omniClickByIcon.calledOnce).to.be.true;
    expect(omniServiceStub.omniClickByIcon.firstCall.args[1].icon).to.equal('search magnifier');
  });

  it('should throw on smartTap with empty text and no icon', async () => {
    const driver = { sessionId: 'sess-1' };
    try {
      await service.smartTap(driver, {});
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('text');
    }
  });

  it('should route visualTap to omniClickByIcon', async () => {
    const driver = { sessionId: 'sess-1' };
    await service.visualTap(driver, { icon: 'hamburger menu' });
    expect(omniServiceStub.omniClickByIcon.calledOnce).to.be.true;
  });

  it('should throw on visualTap with empty description', async () => {
    const driver = { sessionId: 'sess-1' };
    try {
      await service.visualTap(driver, {});
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('icon');
    }
  });

  it('should call analyzeScreen on OmniVisionService', async () => {
    const driver = { sessionId: 'sess-1' };
    const result = await service.analyzeScreen(driver);
    expect(omniServiceStub.analyzeScreen.calledOnce).to.be.true;
    expect(result).to.have.property('text', 'Welcome');
  });

  it('should call exportUiLensMetadata for uiInventory', async () => {
    const driver = { sessionId: 'sess-1' };
    const result = await service.uiInventory(driver, { maxItems: 50 });
    expect(omniServiceStub.exportUiLensMetadata.calledOnce).to.be.true;
    const opts = omniServiceStub.exportUiLensMetadata.firstCall.args[1];
    expect(opts.maxItems).to.equal(50);
  });

  it('should support assertVisualState', async () => {
    const result = await service.assertVisualState({}, 'the login button should be visible');
    expect(result).to.have.property('result');
    expect(result).to.have.property('message');
  });
});
