import { expect } from 'chai';
import { canvasMaxHeight, stageWidth } from '../../web/src/stageFit';

const portrait = { width: 622, height: 1280 };
const landscape = { width: 1280, height: 622 };

describe('Remote control stage sizing (stageFit.ts)', () => {
  it('asks for the width of the picture at the height the stage allows, plus its frame and keys', () => {
    expect(stageWidth(portrait, 662)).to.equal(311 + 130);
    expect(stageWidth(landscape, 333)).to.equal(640 + 130);
  });

  it('never asks for more than the picture’s own pixels', () => {
    expect(stageWidth(landscape, 2000)).to.equal(1280 + 130);
  });

  it('never goes below the width the viewer’s header needs', () => {
    expect(stageWidth({ width: 360, height: 780 }, 600)).to.equal(440);
  });

  it('follows the picture alone when it turns, so no earlier layout can hold it small or wide', () => {
    const before = stageWidth(landscape, 600);
    stageWidth(portrait, 600);
    expect(stageWidth(landscape, 600)).to.equal(before);
  });

  it('is the minimum where the stage has no height of its own, or the picture no size', () => {
    expect(stageWidth(landscape, null)).to.equal(440);
    expect(stageWidth({ width: 0, height: 0 }, 600)).to.equal(440);
  });

  it('leaves room for the frame inside a measured stage, and keeps the picture usable', () => {
    expect(canvasMaxHeight(700, false)).to.equal('678px');
    expect(canvasMaxHeight(100, false)).to.equal('160px');
  });

  it('follows the window where the page scrolls, with a floor that is only a maximum', () => {
    // A minimum height would stretch a wide picture on a narrow phone.
    expect(canvasMaxHeight(null, false)).to.equal('max(240px, calc(100vh - 360px))');
    expect(canvasMaxHeight(null, true)).to.equal('max(240px, calc(100vh - 300px))');
  });
});
