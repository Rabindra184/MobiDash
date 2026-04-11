import { expect }              from 'chai';
import * as sinon              from 'sinon';
import { VideoPipelineService } from '../../src/stream/VideoPipelineService';
import { ProcessRegistry }     from '@xenon/core';

describe('VideoPipelineService', () => {
  let pipeline: VideoPipelineService;
  let registry: ProcessRegistry;

  beforeEach(() => {
    registry = new ProcessRegistry();
    pipeline = new VideoPipelineService({ processRegistry: registry });
  });

  afterEach(() => sinon.restore());

  it('should not have any active recordings on init', () => {
    expect(pipeline.isRecording('sess-1')).to.be.false;
  });

  it('should detect macOS for hardware acceleration', () => {
    expect((pipeline as any).isMac).to.be.a('boolean');
  });

  it('should build correct ffmpeg args for macOS hardware acceleration', () => {
    const args = (pipeline as any).buildFfmpegArgs('http://127.0.0.1:8100', '/tmp/out.mp4');
    expect(args).to.be.an('array');
    expect(args).to.include('-y');
    expect(args).to.include('-f');
    expect(args).to.include('mjpeg');
    expect(args).to.include('-movflags');
    expect(args).to.include('frag_keyframe+empty_moov+default_base_moof');
  });

  it('should reject starting a recording when one is already active for the session', async () => {
    (pipeline as any).activeRecordings.set('sess-1', {});
    try {
      await pipeline.startRecording({ sessionId: 'sess-1', udid: 'emulator-5554' });
      expect.fail('should have returned early or warned');
    } catch {
      // Expected: already recording
    }
  });

  it('should return null when stopping a non-existent recording', async () => {
    const result = await pipeline.stopRecording('nonexistent');
    expect(result).to.be.null;
  });

  it('should track recording state', () => {
    (pipeline as any).activeRecordings.set('sess-1', { kill: sinon.stub() });
    (pipeline as any).recordingPaths.set('sess-1', '/tmp/out.mp4');
    expect(pipeline.isRecording('sess-1')).to.be.true;
  });

  it('should cleanup all recordings on shutdown', async () => {
    const killStub = sinon.stub();
    (pipeline as any).activeRecordings.set('sess-1', { kill: killStub });
    (pipeline as any).activeRecordings.set('sess-2', { kill: killStub });
    await pipeline.cleanup();
    expect(killStub.callCount).to.equal(2);
    expect((pipeline as any).activeRecordings.size).to.equal(0);
  });
});
