import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookDispatcher } from '../../src/webhooks/WebhookDispatcher';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';

describe('WebhookDispatcher', () => {
  let dispatcher: WebhookDispatcher;
  let registryStub: sinon.SinonStubbedInstance<WebhookRegistry>;
  let httpPostStub: sinon.SinonStub;
  let deliveryLogStub: any;

  beforeEach(() => {
    registryStub = sinon.createStubInstance(WebhookRegistry);
    httpPostStub = sinon.stub().resolves({ status: 200 });
    deliveryLogStub = {
      logAttempt: sinon.stub().resolves(),
      markSuccess: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
    };
    // backoffBaseMs: 0 bypasses sleep between retries for fast tests
    dispatcher = new WebhookDispatcher(
      registryStub as any,
      httpPostStub,
      deliveryLogStub,
      { backoffBaseMs: 0 },
    );
  });

  afterEach(() => sinon.restore());

  it('should dispatch event to all matching webhook configs', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://hook1.example.com', type: 'generic', events: '["session.start"]', active: true },
      { id: 'wh-2', url: 'https://hook2.example.com', type: 'slack', events: '["session.start"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    await dispatcher.dispatch('session.start', { sessionId: 'sess-1', udid: 'dev-1' });

    expect(httpPostStub.callCount).to.equal(2);
    expect(httpPostStub.firstCall.args[0]).to.equal('https://hook1.example.com');
    expect(httpPostStub.secondCall.args[0]).to.equal('https://hook2.example.com');
  });

  it('should not dispatch to inactive or unmatched configs', async () => {
    registryStub.findByEvent.resolves([]);

    await dispatcher.dispatch('session.start', { sessionId: 'sess-1' });
    expect(httpPostStub.called).to.be.false;
  });

  it('should retry up to 3 times on failure with exponential backoff', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://flaky.example.com', type: 'generic', events: '["device.offline"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    httpPostStub
      .onFirstCall().rejects(new Error('Connection refused'))
      .onSecondCall().rejects(new Error('Timeout'))
      .onThirdCall().resolves({ status: 200 });

    await dispatcher.dispatch('device.offline', { udid: 'dev-1' });

    expect(httpPostStub.callCount).to.equal(3);
    expect(deliveryLogStub.markSuccess.calledOnce).to.be.true;
  });

  it('should mark delivery as failed after 3 unsuccessful retries', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://down.example.com', type: 'generic', events: '["node.dead"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    httpPostStub.rejects(new Error('Connection refused'));

    await dispatcher.dispatch('node.dead', { nodeId: 'node-1' });

    expect(httpPostStub.callCount).to.equal(3);
    expect(deliveryLogStub.markFailed.calledOnce).to.be.true;
  });

  it('should format Slack payload with attachments', () => {
    const payload = dispatcher.formatSlackPayload('device.offline', { udid: 'dev-1', host: '10.0.0.5' });
    expect(payload).to.have.property('attachments');
    expect(payload.attachments).to.be.an('array');
    expect(payload.attachments[0]).to.have.property('text');
    expect(payload.attachments[0]).to.have.property('color');
  });

  it('should substitute {{key}} placeholders in custom payload templates', () => {
    const template = '{"text": "Device {{udid}} went {{status}} on {{host}}"}';
    const data = { udid: 'dev-1', status: 'offline', host: 'node-1' };
    const result = dispatcher.substituteTemplate(template, data);
    expect(result).to.equal('{"text": "Device dev-1 went offline on node-1"}');
  });
});
