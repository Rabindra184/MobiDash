import { expect } from 'chai';
import sinon from 'sinon';
import { AiService } from '../../src/ai/AiService';

describe('AiService', () => {
  afterEach(() => sinon.restore());

  describe('construction', () => {
    it('should be disabled when provider is "none"', () => {
      const svc = new AiService({ provider: 'none' });
      expect(svc.isEnabled()).to.be.false;
    });

    it('should be disabled when apiKey is missing', () => {
      const svc = new AiService({ provider: 'anthropic' });
      expect(svc.isEnabled()).to.be.false;
    });

    it('should return null from visualFind when disabled', async () => {
      const svc = new AiService({ provider: 'none' });
      const result = await svc.visualFind('base64data', 'a login button');
      expect(result).to.be.null;
    });

    it('should return null from healLocator when disabled', async () => {
      const svc = new AiService({ provider: 'none' });
      const result = await svc.healLocator({
        selector: '#btn',
        strategy: 'css',
        xml: '<xml/>',
      });
      expect(result).to.be.null;
    });
  });

  describe('parseJsonResponse', () => {
    let svc: AiService;
    beforeEach(() => {
      svc = new AiService({ provider: 'none' });
    });

    it('should parse plain JSON', () => {
      const result = (svc as any).parseJsonResponse('{"x": 100, "y": 200, "found": true}');
      expect(result).to.deep.equal({ x: 100, y: 200, found: true });
    });

    it('should strip markdown code fences', () => {
      const raw = '```json\n{"x": 10, "y": 20}\n```';
      const result = (svc as any).parseJsonResponse(raw);
      expect(result).to.deep.equal({ x: 10, y: 20 });
    });

    it('should extract JSON from prefixed text', () => {
      const raw = 'Here is the result: {"recommendedXpath": "//button"}';
      const result = (svc as any).parseJsonResponse(raw);
      expect(result.recommendedXpath).to.equal('//button');
    });

    it('should return null on invalid JSON', () => {
      expect((svc as any).parseJsonResponse('not json')).to.be.null;
      expect((svc as any).parseJsonResponse('')).to.be.null;
    });
  });

  describe('with injected provider', () => {
    let svc: AiService;
    let generateTextStub: sinon.SinonStub;

    beforeEach(() => {
      svc = new AiService({ provider: 'none' });
      generateTextStub = sinon.stub();
      // Inject a fake provider bypassing the real SDK init
      (svc as any).provider = {
        describe: () => 'fake',
        generateText: generateTextStub,
      };
    });

    it('visualFind should return coordinates on valid response', async () => {
      generateTextStub.resolves('{"x": 150, "y": 300, "found": true}');
      const result = await svc.visualFind('base64', 'the login button');
      expect(result).to.deep.equal({ x: 150, y: 300 });
    });

    it('visualFind should return null when element not found', async () => {
      generateTextStub.resolves('{"found": false}');
      const result = await svc.visualFind('base64', 'non-existent element');
      expect(result).to.be.null;
    });

    it('healLocator should return recommendedXpath on valid response', async () => {
      generateTextStub.resolves('{"recommendedXpath": "//button[@id=\\"login\\"]", "reason": "matched by id"}');
      const result = await svc.healLocator({
        selector: '#btn',
        strategy: 'css',
        xml: '<hierarchy><button id="login"/></hierarchy>',
      });
      expect(result).to.not.be.null;
      expect(result!.recommendedXpath).to.equal('//button[@id="login"]');
    });

    it('healLocator should return null when provider gives no xpath', async () => {
      generateTextStub.resolves('{"recommendedXpath": null, "reason": "no match"}');
      const result = await svc.healLocator({
        selector: '#btn',
        strategy: 'css',
        xml: '<xml/>',
      });
      expect(result).to.be.null;
    });

    it('visualFind should return null on provider error', async () => {
      generateTextStub.rejects(new Error('API rate limit'));
      const result = await svc.visualFind('base64', 'button');
      expect(result).to.be.null;
    });

    it('healLocator should return null on provider error', async () => {
      generateTextStub.rejects(new Error('network timeout'));
      const result = await svc.healLocator({ selector: '#btn', strategy: 'css', xml: '<xml/>' });
      expect(result).to.be.null;
    });
  });
});
