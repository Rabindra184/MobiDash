import { expect }          from 'chai';
import * as sinon          from 'sinon';
import { DeviceAllocator } from '../../src/allocation/DeviceAllocator';
import type { NodeRecord } from '../../src/node-registry/NodeRecord';

function makeNode(overrides: Partial<NodeRecord> = {}): NodeRecord {
  return {
    nodeId:        'node-1',
    host:          'localhost',
    port:          4724,
    socketId:      'socket-1',
    lastHeartbeat: Date.now(),
    connectedAt:   Date.now(),
    isDead:        false,
    devices: [{
      udid:     'emulator-5554',
      platform: 'ANDROID',
      version:  '14',
      name:     'Pixel 6',
      status:   'FREE',
    }],
    ...overrides,
  };
}

describe('DeviceAllocator', () => {
  let allocator: DeviceAllocator;
  let getNodesStub: sinon.SinonStub;

  beforeEach(() => {
    getNodesStub = sinon.stub();
    allocator    = new DeviceAllocator({ getNodes: getNodesStub });
  });

  afterEach(() => sinon.restore());

  it('should allocate a matching free device', async () => {
    getNodesStub.returns([makeNode()]);
    const result = await allocator.allocate('sess-1', { platformName: 'Android' });
    expect(result.allocated).to.be.true;
    expect(result.device!.udid).to.equal('emulator-5554');
    expect(result.nodeSocketId).to.equal('socket-1');
  });

  it('should return queued:true if no device matches', async () => {
    getNodesStub.returns([makeNode({ devices: [{ udid: 'e-1', platform: 'ANDROID', version: '14', name: 'x', status: 'BUSY' }] })]);
    const result = await allocator.allocate('sess-1', { platformName: 'Android' });
    expect(result.allocated).to.be.false;
    expect(result.queued).to.be.true;
  });

  it('should not double-allocate under concurrent calls', async () => {
    getNodesStub.returns([makeNode()]);
    const [r1, r2] = await Promise.all([
      allocator.allocate('sess-1', { platformName: 'Android' }),
      allocator.allocate('sess-2', { platformName: 'Android' }),
    ]);
    const allocatedCount = [r1, r2].filter((r) => r.allocated).length;
    expect(allocatedCount).to.equal(1);
  });

  it('should prefer FREE over BLOCKED devices', async () => {
    const node = makeNode({
      devices: [
        { udid: 'blocked', platform: 'ANDROID', version: '14', name: 'x', status: 'BLOCKED' },
        { udid: 'free',    platform: 'ANDROID', version: '14', name: 'y', status: 'FREE' },
      ],
    });
    getNodesStub.returns([node]);
    const result = await allocator.allocate('sess-1', { platformName: 'Android' });
    expect(result.device!.udid).to.equal('free');
  });

  it('should skip devices that are reserved by another user', async () => {
    const node = makeNode({
      devices: [
        { udid: 'reserved', platform: 'ANDROID', version: '14', name: 'x', status: 'FREE', reservedBy: 'alice' } as any,
        { udid: 'free',     platform: 'ANDROID', version: '14', name: 'y', status: 'FREE' },
      ],
    });
    getNodesStub.returns([node]);
    const result = await allocator.allocate('sess-1', { platformName: 'Android' });
    expect(result.device!.udid).to.equal('free');
  });

  it('should skip devices that are userBlocked', async () => {
    const node = makeNode({
      devices: [
        { udid: 'blocked-user', platform: 'ANDROID', version: '14', name: 'x', status: 'FREE', userBlocked: true } as any,
        { udid: 'free',         platform: 'ANDROID', version: '14', name: 'y', status: 'FREE' },
      ],
    });
    getNodesStub.returns([node]);
    const result = await allocator.allocate('sess-1', { platformName: 'Android' });
    expect(result.device!.udid).to.equal('free');
  });

  it('should match devices by required tags when caps include "xenon:tags"', async () => {
    const node = makeNode({
      devices: [
        { udid: 'untagged', platform: 'ANDROID', version: '14', name: 'x', status: 'FREE' },
        { udid: 'tagged',   platform: 'ANDROID', version: '14', name: 'y', status: 'FREE', tags: '["smoke","fast"]' } as any,
      ],
    });
    getNodesStub.returns([node]);
    const result = await allocator.allocate('sess-1', {
      platformName: 'Android',
      'xenon:tags': ['smoke'],
    });
    expect(result.device!.udid).to.equal('tagged');
  });
});
