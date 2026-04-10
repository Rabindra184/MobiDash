import { expect }    from 'chai';
import * as sinon    from 'sinon';
import { HubClient } from '../../src/hub-client/HubClient';

describe('HubClient', () => {
  afterEach(() => sinon.restore());

  it('should instantiate without connecting', () => {
    const client = new HubClient({ hubUrl: 'ws://hub:4723', nodeToken: 'secret', nodeId: 'n1', host: 'localhost', port: 4724 });
    expect(client).to.be.instanceOf(HubClient);
    expect(client.isConnected()).to.be.false;
  });

  it('should queue outbound events when disconnected', () => {
    const client = new HubClient({ hubUrl: 'ws://hub:4723', nodeToken: 'secret', nodeId: 'n1', host: 'localhost', port: 4724 });
    client.send('node:heartbeat', { nodeId: 'n1', timestamp: Date.now(), deviceCount: 0 });
    expect((client as any).outboundQueue).to.have.length(1);
  });

  it('should register an event handler', () => {
    const client  = new HubClient({ hubUrl: 'ws://hub:4723', nodeToken: 'secret', nodeId: 'n1', host: 'localhost', port: 4724 });
    const handler = sinon.stub();
    client.on('hub:allocate', handler);
    expect((client as any).handlers.has('hub:allocate')).to.be.true;
  });
});
