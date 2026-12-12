import { expect } from 'chai';
import { nodeProtocol } from '@xenon-device-management/core';
import { cacheFrame, gopHasKeyframe } from '../../src/stream/gopCache';

const frame = (flags: number, n: number) => Buffer.from([flags, 0, 0, 0, 0, 0, 0, 0, n, n]);
const CONFIG = nodeProtocol.MEDIA_FLAG_CONFIG;
const KEY = nodeProtocol.MEDIA_FLAG_KEYFRAME;

function feed(frames: Buffer[], max: number): Buffer[] {
  let gop: Buffer[] = [];
  for (const f of frames) gop = cacheFrame(gop, f, max);
  return gop;
}

describe('late-viewer frame cache', () => {
  it('keeps the config, the last keyframe and every frame after it', () => {
    const c = frame(CONFIG, 1);
    const k1 = frame(KEY, 2);
    const k2 = frame(KEY, 4);
    const d = frame(0, 5);
    expect(feed([c, k1, frame(0, 3), k2, d], 10)).to.deep.equal([c, k2, d]);
  });

  it('drops back to the config alone when a group outgrows the cache, never leaving a hole', () => {
    const c = frame(CONFIG, 1);
    const gop = feed([c, frame(KEY, 2), frame(0, 3), frame(0, 4), frame(0, 5)], 3);
    expect(gop).to.deep.equal([c]);
    expect(gopHasKeyframe(gop)).to.equal(false);
    // Later deltas are not cached either: a viewer given them could not decode them.
    expect(cacheFrame(gop, frame(0, 6), 3)).to.deep.equal([c]);
    // The next keyframe starts a whole group again.
    const k = frame(KEY, 7);
    expect(cacheFrame(gop, k, 3)).to.deep.equal([c, k]);
  });

  it('caches no delta before the first keyframe, and a new config replaces everything', () => {
    const c1 = frame(CONFIG, 1);
    expect(feed([c1, frame(0, 2)], 10)).to.deep.equal([c1]);
    const c2 = frame(CONFIG, 3);
    expect(feed([c1, frame(KEY, 2), c2], 10)).to.deep.equal([c2]);
  });

  it('keeps only the newest image of a JPEG stream, whose every frame is a keyframe', () => {
    const j2 = frame(KEY, 2);
    expect(feed([frame(KEY, 1), j2], 10)).to.deep.equal([j2]);
  });
});
