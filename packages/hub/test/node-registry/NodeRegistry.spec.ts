import { expect }       from 'chai';
import * as sinon       from 'sinon';
import { NodeRegistry } from '../../src/node-registry/NodeRegistry';

describe('NodeRegistry', () => {
  let registry: NodeRegistry;
  let clock:    sinon.SinonFakeTimers;

  beforeEach(() => {
    clock    = sinon.useFakeTimers();
    registry = new NodeRegistry({ heartbeatIntervalMs: 5_000, heartbeatTimeoutMs: 15_000 });
  });

  afterEach(() => {
    registry.stop();
    clock.restore();
    sinon.restore();
  });

  it('should register a node', () => {
    registry.register('socket-1', { nodeId: 'node-1', host: 'localhost', port: 4724, devices: [] });
    expect(registry.getNode('socket-1')).to.not.be.null;
    expect(registry.getNode('socket-1')!.nodeId).to.equal('node-1');
  });

  it('should update heartbeat timestamp', () => {
    registry.register('socket-1', { nodeId: 'node-1', host: 'localhost', port: 4724, devices: [] });
    const before = registry.getNode('socket-1')!.lastHeartbeat;
    clock.tick(1000);
    registry.heartbeat('socket-1');
    const after = registry.getNode('socket-1')!.lastHeartbeat;
    expect(after).to.be.greaterThan(before);
  });

  it('should declare a node dead after 3 missed heartbeats (15s)', () => {
    const deadSpy = sinon.spy();
    registry.on('node:dead', deadSpy);
    registry.register('socket-1', { nodeId: 'node-1', host: 'localhost', port: 4724, devices: [] });
    registry.start();
    clock.tick(16_000);
    expect(deadSpy.calledOnce).to.be.true;
    expect(deadSpy.firstCall.args[0].nodeId).to.equal('node-1');
  });

  it('should not declare a node dead if heartbeats are current', () => {
    const deadSpy = sinon.spy();
    registry.on('node:dead', deadSpy);
    registry.register('socket-1', { nodeId: 'node-1', host: 'localhost', port: 4724, devices: [] });
    registry.start();
    clock.tick(5_000);
    registry.heartbeat('socket-1');
    clock.tick(5_000);
    registry.heartbeat('socket-1');
    clock.tick(5_000);
    expect(deadSpy.called).to.be.false;
  });

  it('should remove a node on disconnect', () => {
    registry.register('socket-1', { nodeId: 'node-1', host: 'localhost', port: 4724, devices: [] });
    registry.remove('socket-1');
    expect(registry.getNode('socket-1')).to.be.null;
  });
});
