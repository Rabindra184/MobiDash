import { expect }        from 'chai';
import * as sinon        from 'sinon';
import { StreamManager } from '../../src/stream/StreamManager';
import { ProcessRegistry } from '@xenon/core';

describe('StreamManager', () => {
  let registry: ProcessRegistry;
  let manager:  StreamManager;

  beforeEach(() => {
    registry = new ProcessRegistry();
    manager  = new StreamManager({ processRegistry: registry, maxConcurrent: 3 });
  });

  afterEach(() => sinon.restore());

  it('should start empty', () => {
    expect(manager.activeCount()).to.equal(0);
  });

  it('should reject starting a stream when at max capacity', async () => {
    for (let i = 0; i < 3; i++) {
      (manager as any).active.set(`sess-${i}`, {});
    }
    try {
      await manager.start('sess-overflow', 'emulator-5554', 'android');
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('max');
    }
  });

  it('should stop a non-existent session without throwing', () => {
    expect(() => manager.stop('nonexistent')).not.to.throw();
  });

  it('should track active session count', () => {
    (manager as any).active.set('sess-1', {});
    expect(manager.activeCount()).to.equal(1);
  });
});
