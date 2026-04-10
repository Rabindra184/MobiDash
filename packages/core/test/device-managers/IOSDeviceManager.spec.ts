import { expect } from 'chai';
import * as sinon from 'sinon';
import { IOSDeviceManager } from '../../src/device-managers/IOSDeviceManager';
import { ProcessRegistry }  from '../../src/process/ProcessRegistry';

describe('IOSDeviceManager', () => {
  let registry: ProcessRegistry;
  let manager: IOSDeviceManager;

  beforeEach(() => {
    registry = new ProcessRegistry();
    manager  = new IOSDeviceManager(registry);
  });

  afterEach(() => sinon.restore());

  it('should instantiate without throwing', () => {
    expect(manager).to.be.instanceOf(IOSDeviceManager);
  });

  it('should expose a processRegistry', () => {
    expect((manager as any).processRegistry).to.equal(registry);
  });

  it('should kill all processes on shutdown via registry', () => {
    const killAllStub = sinon.stub(registry, 'killAll');
    manager.shutdown();
    expect(killAllStub.calledOnce).to.be.true;
  });
});
