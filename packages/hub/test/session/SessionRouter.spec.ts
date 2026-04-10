import { expect }         from 'chai';
import * as sinon         from 'sinon';
import { SessionRouter }  from '../../src/session/SessionRouter';
import { DeviceAllocator } from '../../src/allocation/DeviceAllocator';

describe('SessionRouter', () => {
  let allocatorStub: sinon.SinonStubbedInstance<DeviceAllocator>;
  let emitStub:      sinon.SinonStub;
  let router:        SessionRouter;

  beforeEach(() => {
    allocatorStub = sinon.createStubInstance(DeviceAllocator);
    emitStub      = sinon.stub();
    router        = new SessionRouter({
      allocator:     allocatorStub as unknown as DeviceAllocator,
      emitToNode:    emitStub,
      sessionTtlMs:  5_000,
    });
  });

  afterEach(() => sinon.restore());

  it('should create a session and emit ALLOCATE to the node', async () => {
    allocatorStub.allocate.resolves({
      allocated:     true,
      queued:        false,
      device:        { udid: 'e-1', platform: 'ANDROID', version: '14', name: 'x', status: 'FREE' },
      nodeSocketId:  'socket-1',
    });

    const result = await router.create({ platformName: 'Android' }, 'trace-1');

    expect(result.status).to.equal('ALLOCATED');
    expect(emitStub.calledOnce).to.be.true;
    expect(emitStub.firstCall.args[0]).to.equal('socket-1');
    expect(emitStub.firstCall.args[1]).to.equal('hub:allocate');
  });

  it('should return queued status when no device is available', async () => {
    allocatorStub.allocate.resolves({ allocated: false, queued: true });
    const result = await router.create({ platformName: 'Android' }, 'trace-2');
    expect(result.status).to.equal('QUEUED');
    expect(emitStub.called).to.be.false;
  });
});
