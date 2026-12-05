import { expect } from 'chai';
import { parseRecordingLimits, RECORDING_BYTES_LIMIT } from '../../src/session/recordingConfig';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('Recording limits', () => {
  it('defaults to 1 GiB, one hour, 1280 pixels and 2 Mbps', () => {
    expect(parseRecordingLimits({}, 2 * GIB)).to.deep.equal({
      maxBytes: GIB,
      maxSeconds: 3600,
      maxSize: 1280,
      bitRate: 2_000_000,
    });
  });

  it('reads the recording bit rate within 250 kbps to 20 Mbps', () => {
    expect(parseRecordingLimits({ XENON_RECORDING_BIT_RATE: '4000000' }, GIB).bitRate).to.equal(
      4_000_000,
    );
    expect(() => parseRecordingLimits({ XENON_RECORDING_BIT_RATE: '100000' }, GIB)).to.throw(
      'XENON_RECORDING_BIT_RATE',
    );
    expect(() => parseRecordingLimits({ XENON_RECORDING_BIT_RATE: '8M' }, GIB)).to.throw(
      'XENON_RECORDING_BIT_RATE',
    );
  });

  it('never allows a recording larger than an artifact may be', () => {
    expect(parseRecordingLimits({}, 100 * MIB).maxBytes).to.equal(100 * MIB);
    expect(
      parseRecordingLimits({ XENON_RECORDING_MAX_BYTES: String(2 * GIB) }, 500 * MIB).maxBytes,
    ).to.equal(500 * MIB);
  });

  it('never allows more than a 32-bit MP4 can hold', () => {
    const limits = parseRecordingLimits(
      { XENON_RECORDING_MAX_BYTES: String(RECORDING_BYTES_LIMIT) },
      5 * GIB,
    );
    expect(limits.maxBytes).to.equal(RECORDING_BYTES_LIMIT);
    expect(() =>
      parseRecordingLimits({ XENON_RECORDING_MAX_BYTES: String(4 * GIB) }, 5 * GIB),
    ).to.throw('XENON_RECORDING_MAX_BYTES');
  });

  it('reads the settings and refuses nonsense', () => {
    expect(
      parseRecordingLimits(
        { XENON_RECORDING_MAX_SECONDS: '600', XENON_RECORDING_MAX_SIZE: '1920' },
        2 * GIB,
      ),
    ).to.include({ maxSeconds: 600, maxSize: 1920 });
    expect(() => parseRecordingLimits({ XENON_RECORDING_MAX_SECONDS: '0' }, GIB)).to.throw(
      'XENON_RECORDING_MAX_SECONDS',
    );
    expect(() => parseRecordingLimits({ XENON_RECORDING_MAX_SIZE: 'big' }, GIB)).to.throw(
      'XENON_RECORDING_MAX_SIZE',
    );
  });
});
