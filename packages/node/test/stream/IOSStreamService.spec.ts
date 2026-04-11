import { expect } from 'chai';
import sinon from 'sinon';
import { IOSStreamService } from '../../src/stream/IOSStreamService';

describe('IOSStreamService', () => {
  let service: IOSStreamService;
  let mockDeviceStore: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub().resolves({
        udid: 'ABC-123-DEF',
        platform: 'ios',
        host: 'localhost',
        wdaLocalPort: 8100,
        mjpegServerPort: 9100,
      }),
      updateDevice: sinon.stub().resolves(),
    };
    service = new IOSStreamService(mockDeviceStore, { enableWatchdog: false });
  });

  afterEach(async () => {
    await service.cleanup();
    sinon.restore();
  });

  it('should initialize with no sessions', () => {
    expect(service.getStreamStatus('ABC-123-DEF')).to.be.undefined;
  });

  it('should track WDA session IDs', () => {
    service.setWDASessionId('ABC-123-DEF', 'session-xyz');
    expect(service.getWDASessionId('ABC-123-DEF')).to.equal('session-xyz');
  });

  it('should clear WDA session ID with empty string', () => {
    service.setWDASessionId('ABC-123-DEF', 'session-xyz');
    service.setWDASessionId('ABC-123-DEF', '');
    expect(service.getWDASessionId('ABC-123-DEF')).to.equal('');
  });

  it('should update viewer count', () => {
    (service as any).sessions.set('ABC-123-DEF', {
      udid: 'ABC-123-DEF',
      wdaPort: 8100,
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('ABC-123-DEF', 1);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(1);
    service.updateViewerCount('ABC-123-DEF', 1);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(2);
    service.updateViewerCount('ABC-123-DEF', -3);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(0);
  });

  it('should stop a session and clean up processes', async () => {
    const mockProcess = { kill: sinon.stub(), exitCode: null };
    (service as any).sessions.set('ABC-123-DEF', {
      udid: 'ABC-123-DEF',
      wdaProcess: mockProcess,
      forwardWDAProcess: mockProcess,
      forwardMJPEGProcess: mockProcess,
      tunnelProcess: null,
      wdaPort: 8100,
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    await service.stopStream('ABC-123-DEF');
    expect(service.getStreamStatus('ABC-123-DEF')).to.be.undefined;
    expect(mockProcess.kill.callCount).to.be.greaterThanOrEqual(2);
  });

  it('should handle stop of non-existent stream gracefully', async () => {
    await service.stopStream('nonexistent');
  });

  describe('recovery cooldown', () => {
    it('should allow recovery when no cooldown is active', () => {
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.true;
    });

    it('should block recovery during cooldown period', () => {
      (service as any).markRecoveryAttempt('ABC-123-DEF');
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.false;
    });

    it('should allow recovery after cooldown expires', () => {
      (service as any).recoveryCooldowns.set('ABC-123-DEF', Date.now() - 60000);
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.true;
    });
  });

  describe('WDA running check', () => {
    it('should detect WDA as not running on unused port', async () => {
      const isRunning = await service.isWDARunning(19999, 0);
      expect(isRunning).to.be.false;
    });
  });
});
