import { expect } from 'chai';
import * as sinon from 'sinon';
import { EventBus, WebhookEventTypes } from '../../src/events';

describe('EventBus', () => {
  afterEach(() => {
    EventBus.removeAllListeners();
  });

  it('should export WebhookEventTypes constants', () => {
    expect(WebhookEventTypes.SESSION_START).to.equal('session.start');
    expect(WebhookEventTypes.SESSION_END).to.equal('session.end');
    expect(WebhookEventTypes.SESSION_FAIL).to.equal('session.fail');
    expect(WebhookEventTypes.DEVICE_ONLINE).to.equal('device.online');
    expect(WebhookEventTypes.DEVICE_OFFLINE).to.equal('device.offline');
    expect(WebhookEventTypes.NODE_REGISTER).to.equal('node.register');
    expect(WebhookEventTypes.NODE_DEAD).to.equal('node.dead');
  });

  it('should be a singleton EventEmitter', () => {
    const handler = sinon.stub();
    EventBus.on('test-event', handler);
    EventBus.emit('test-event', { foo: 'bar' });
    expect(handler.calledOnce).to.be.true;
    expect(handler.firstCall.args[0]).to.deep.equal({ foo: 'bar' });
  });

  it('should support multiple handlers for the same event', () => {
    const h1 = sinon.stub();
    const h2 = sinon.stub();
    EventBus.on(WebhookEventTypes.SESSION_START, h1);
    EventBus.on(WebhookEventTypes.SESSION_START, h2);
    EventBus.emit(WebhookEventTypes.SESSION_START, { sessionId: 's1' });
    expect(h1.calledOnce).to.be.true;
    expect(h2.calledOnce).to.be.true;
  });
});
