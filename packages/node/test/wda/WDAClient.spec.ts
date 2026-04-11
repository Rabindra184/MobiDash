import { expect } from 'chai';
import sinon from 'sinon';
import { WDAClient } from '../../src/wda/WDAClient';

describe('WDAClient', () => {
  let client: WDAClient;

  beforeEach(() => {
    client = new WDAClient();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('command serialization', () => {
    it('should serialize commands for the same device', async () => {
      const order: number[] = [];
      const slowAction = async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 50));
        order.push(2);
        return 'first';
      };
      const fastAction = async () => {
        order.push(3);
        return 'second';
      };

      const p1 = (client as any).executeSerializedCommand('device1', slowAction);
      const p2 = (client as any).executeSerializedCommand('device1', fastAction);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).to.equal('first');
      expect(r2).to.equal('second');
      expect(order).to.deep.equal([1, 2, 3]);
    });

    it('should allow parallel commands for different devices', async () => {
      const order: string[] = [];
      const action1 = async () => {
        order.push('d1-start');
        await new Promise((r) => setTimeout(r, 30));
        order.push('d1-end');
        return 'a';
      };
      const action2 = async () => {
        order.push('d2-start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('d2-end');
        return 'b';
      };

      const p1 = (client as any).executeSerializedCommand('device1', action1);
      const p2 = (client as any).executeSerializedCommand('device2', action2);

      await Promise.all([p1, p2]);
      expect(order.indexOf('d2-end')).to.be.lessThan(order.indexOf('d1-end'));
    });

    it('should not block queue on error', async () => {
      const failAction = async () => { throw new Error('boom'); };
      const okAction = async () => 'ok';

      const p1 = (client as any).executeSerializedCommand('device1', failAction).catch(() => 'caught');
      const p2 = (client as any).executeSerializedCommand('device1', okAction);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).to.equal('caught');
      expect(r2).to.equal('ok');
    });
  });

  describe('status endpoints bypass serialization', () => {
    it('should identify status endpoints as non-serialized', () => {
      const isStatus = (client as any).isStatusEndpoint('/status');
      expect(isStatus).to.be.true;
    });

    it('should identify health endpoints as non-serialized', () => {
      const isStatus = (client as any).isStatusEndpoint('/health');
      expect(isStatus).to.be.true;
    });

    it('should not bypass serialization for action endpoints', () => {
      const isStatus = (client as any).isStatusEndpoint('/actions');
      expect(isStatus).to.be.false;
    });
  });

  describe('tap', () => {
    it('should send W3C pointer actions for tap', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: { value: null } });
      await client.tap('device1', 100, 200);

      expect(sendStub.calledOnce).to.be.true;
      const [udid, method, endpoint, data] = sendStub.firstCall.args;
      expect(udid).to.equal('device1');
      expect(method).to.equal('post');
      expect(endpoint).to.equal('/actions');
      expect(data.actions[0].type).to.equal('pointer');
      expect(data.actions[0].actions).to.have.length(4);
    });
  });

  describe('swipe', () => {
    it('should send W3C pointer actions for swipe', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: { value: null } });
      await client.swipe('device1', 10, 20, 300, 400, 500);

      expect(sendStub.calledOnce).to.be.true;
      const [, , endpoint, data] = sendStub.firstCall.args;
      expect(endpoint).to.equal('/actions');
      expect(data.actions[0].actions).to.have.length(5);
    });
  });

  describe('typeText', () => {
    it('should buffer and flush text input', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });

      client.typeText('device1', 'hel');
      client.typeText('device1', 'lo');

      await new Promise((r) => setTimeout(r, 300));

      expect(sendStub.calledOnce).to.be.true;
      const [, , endpoint, data] = sendStub.firstCall.args;
      expect(endpoint).to.equal('/wda/type');
      expect(data.text).to.equal('hello');
    });
  });

  describe('pressKey', () => {
    it('should send pressButton for hardware keys', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });
      await client.pressKey('device1', 'home');
      expect(sendStub.calledOnce).to.be.true;
      expect(sendStub.firstCall.args[2]).to.equal('/wda/pressButton');
    });

    it('should send wda/keys for enter key', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });
      await client.pressKey('device1', 'enter');
      expect(sendStub.calledOnce).to.be.true;
      expect(sendStub.firstCall.args[2]).to.equal('/wda/keys');
    });
  });

  describe('session management', () => {
    it('should cache WDA connection info', () => {
      (client as any).wdaConnectionCache.set('device1:8100', {
        host: '127.0.0.1',
        pathPrefix: '/session/abc',
        sessionId: 'abc',
      });

      const cached = (client as any).wdaConnectionCache.get('device1:8100');
      expect(cached.sessionId).to.equal('abc');
    });
  });
});
