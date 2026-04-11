import { expect }           from 'chai';
import * as sinon           from 'sinon';
import { DeviceLogService } from '../../src/device/DeviceLogService';
import { ProcessRegistry }  from '@xenon/core';

describe('DeviceLogService', () => {
  let service: DeviceLogService;
  let registry: ProcessRegistry;

  beforeEach(() => {
    registry = new ProcessRegistry();
    service = new DeviceLogService({ processRegistry: registry });
  });

  afterEach(() => {
    service.stopAll();
    sinon.restore();
  });

  it('should start empty with no captures', () => {
    expect(service.activeCaptureCount()).to.equal(0);
  });

  it('should track active captures', () => {
    (service as any).activeCaptures.set('device-1', { proc: null, logs: [] });
    expect(service.activeCaptureCount()).to.equal(1);
  });

  it('should buffer log lines', () => {
    (service as any).activeCaptures.set('device-1', { proc: null, logs: [] });
    (service as any).bufferLine('device-1', 'INFO: App started');
    (service as any).bufferLine('device-1', 'DEBUG: Rendering view');
    const flushed = service.flush();
    expect(flushed).to.have.length(2);
    expect(flushed[0]).to.have.property('line', 'INFO: App started');
    expect(flushed[0]).to.have.property('udid', 'device-1');
  });

  it('should deduplicate identical consecutive log lines', () => {
    (service as any).activeCaptures.set('device-1', { proc: null, logs: [] });
    (service as any).bufferLine('device-1', 'WARN: Same message');
    (service as any).bufferLine('device-1', 'WARN: Same message');
    (service as any).bufferLine('device-1', 'WARN: Same message');
    const flushed = service.flush();
    expect(flushed).to.have.length(1);
  });

  it('should not deduplicate different lines', () => {
    (service as any).activeCaptures.set('device-1', { proc: null, logs: [] });
    (service as any).bufferLine('device-1', 'INFO: Line 1');
    (service as any).bufferLine('device-1', 'INFO: Line 2');
    const flushed = service.flush();
    expect(flushed).to.have.length(2);
  });

  it('should flush and clear the buffer', () => {
    (service as any).activeCaptures.set('device-1', { proc: null, logs: [] });
    (service as any).bufferLine('device-1', 'INFO: Test line');
    const first = service.flush();
    expect(first).to.have.length(1);
    const second = service.flush();
    expect(second).to.have.length(0);
  });

  it('should stop a capture by udid', () => {
    const killStub = sinon.stub();
    (service as any).activeCaptures.set('device-1', { proc: { kill: killStub }, logs: [] });
    service.stopCapture('device-1');
    expect(killStub.calledOnce).to.be.true;
    expect(service.activeCaptureCount()).to.equal(0);
  });

  it('should stop all captures', () => {
    const killStub = sinon.stub();
    (service as any).activeCaptures.set('d1', { proc: { kill: killStub }, logs: [] });
    (service as any).activeCaptures.set('d2', { proc: { kill: killStub }, logs: [] });
    service.stopAll();
    expect(killStub.callCount).to.equal(2);
    expect(service.activeCaptureCount()).to.equal(0);
  });
});
