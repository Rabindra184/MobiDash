import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceLockManager } from '../../src/device-managers/DeviceLockManager';

describe('DeviceLockManager', () => {
  let lockManager: DeviceLockManager;

  beforeEach(() => {
    lockManager = new DeviceLockManager();
  });

  it('should instantiate without throwing', () => {
    expect(lockManager).to.be.instanceOf(DeviceLockManager);
  });

  it('should not be locked for an unknown udid', () => {
    expect(lockManager.isLocked('unknown-device')).to.be.false;
  });

  it('should acquire lock and execute the function', async () => {
    const fn = sinon.stub().resolves('result-value');
    const result = await lockManager.acquire('emulator-5554', fn);
    expect(fn.calledOnce).to.be.true;
    expect(result).to.equal('result-value');
  });

  it('should report locked status while function is executing', async () => {
    let wasLockedDuringExec = false;
    await lockManager.acquire('device-1', async () => {
      wasLockedDuringExec = lockManager.isLocked('device-1');
    });
    expect(wasLockedDuringExec).to.be.true;
  });

  it('should release lock after function completes', async () => {
    await lockManager.acquire('device-2', async () => 'done');
    expect(lockManager.isLocked('device-2')).to.be.false;
  });

  it('should serialize concurrent calls for the same udid', async () => {
    const order: number[] = [];
    const p1 = lockManager.acquire('device-3', async () => {
      await new Promise((r) => setTimeout(r, 50));
      order.push(1);
    });
    const p2 = lockManager.acquire('device-3', async () => {
      order.push(2);
    });
    await Promise.all([p1, p2]);
    expect(order).to.deep.equal([1, 2]);
  });

  it('should allow parallel execution for different udids', async () => {
    const order: string[] = [];
    const p1 = lockManager.acquire('device-A', async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('A');
    });
    const p2 = lockManager.acquire('device-B', async () => {
      order.push('B');
    });
    await Promise.all([p1, p2]);
    expect(order[0]).to.equal('B');
    expect(order[1]).to.equal('A');
  });

  it('should propagate errors from the locked function', async () => {
    try {
      await lockManager.acquire('device-err', async () => {
        throw new Error('device crashed');
      });
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.equal('device crashed');
    }
    expect(lockManager.isLocked('device-err')).to.be.false;
  });
});
