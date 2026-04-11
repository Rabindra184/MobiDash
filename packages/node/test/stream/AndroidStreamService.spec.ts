import { expect } from 'chai';
import sinon from 'sinon';
import { AndroidStreamService } from '../../src/stream/AndroidStreamService';

describe('AndroidStreamService', () => {
  let service: AndroidStreamService;
  let mockDeviceStore: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub().resolves({ udid: 'emulator-5554', platform: 'android', host: 'localhost' }),
      updateDevice: sinon.stub().resolves(),
    };
    service = new AndroidStreamService(mockDeviceStore, { enableWatchdog: false });
  });

  afterEach(async () => {
    await service.cleanup();
    sinon.restore();
  });

  it('should initialize with no active sessions', () => {
    const status = service.getStreamStatus('emulator-5554');
    expect(status).to.be.undefined;
  });

  it('should return idempotent result if stream already starting', async () => {
    const startPromise = Promise.resolve({ mjpegPort: 9100 });
    (service as any).startPromises.set('emulator-5554', startPromise);

    const result = await service.startStream('emulator-5554');
    expect(result.mjpegPort).to.equal(9100);
  });

  it('should track viewer count', () => {
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: null,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('emulator-5554', 1);
    const session = service.getStreamStatus('emulator-5554');
    expect(session!.viewerCount).to.equal(1);

    service.updateViewerCount('emulator-5554', -1);
    expect(service.getStreamStatus('emulator-5554')!.viewerCount).to.equal(0);
  });

  it('should not go below zero viewer count', () => {
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: null,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('emulator-5554', -5);
    expect(service.getStreamStatus('emulator-5554')!.viewerCount).to.equal(0);
  });

  it('should stop a running stream and clean up', async () => {
    const mockServer = { close: sinon.stub() };
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: mockServer,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    await service.stopStream('emulator-5554');
    expect(service.getStreamStatus('emulator-5554')).to.be.undefined;
    expect(mockServer.close.calledOnce).to.be.true;
  });

  it('should handle stopStream for unknown device gracefully', async () => {
    await service.stopStream('nonexistent');
  });

  describe('MJPEG frame format', () => {
    it('should validate raw screenshot buffer header', () => {
      const w = 100, h = 100, fmt = 1;
      const header = Buffer.alloc(16);
      header.writeInt32LE(w, 0);
      header.writeInt32LE(h, 4);
      header.writeInt32LE(fmt, 8);
      header.writeInt32LE(0, 12);
      const pixels = Buffer.alloc(w * h * 4, 0xFF);
      const buffer = Buffer.concat([header, pixels]);

      expect(buffer.readInt32LE(0)).to.equal(100);
      expect(buffer.readInt32LE(4)).to.equal(100);
      expect(buffer.readInt32LE(8)).to.equal(1);
    });
  });

  describe('cleanup', () => {
    it('should stop all active sessions', async () => {
      const mockServer1 = { close: sinon.stub() };
      const mockServer2 = { close: sinon.stub() };
      (service as any).sessions.set('device1', {
        udid: 'device1', mjpegPort: 9100, server: mockServer1, status: 'running',
        lastViewerAt: Date.now(), viewerCount: 0,
      });
      (service as any).sessions.set('device2', {
        udid: 'device2', mjpegPort: 9101, server: mockServer2, status: 'running',
        lastViewerAt: Date.now(), viewerCount: 0,
      });

      await service.cleanup();
      expect(service.getStreamStatus('device1')).to.be.undefined;
      expect(service.getStreamStatus('device2')).to.be.undefined;
    });
  });
});
