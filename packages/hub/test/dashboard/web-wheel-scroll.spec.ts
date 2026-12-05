import { expect } from 'chai';
import { addWheel } from '../../web/src/wheelScroll';

const none = { dx: 0, dy: 0 };
const wheel = (deltaX: number, deltaY: number, deltaMode = 0) => ({ deltaX, deltaY, deltaMode });

describe('Remote control wheel scrolling (wheelScroll.ts)', () => {
  it('counts a wheel turned towards the user as a scroll down the page', () => {
    // The browser's deltaY grows downwards; Android's vertical scroll grows upwards.
    expect(addWheel(none, wheel(0, 100))).to.deep.equal({ dx: 0, dy: -1 });
    expect(addWheel(none, wheel(0, -50))).to.deep.equal({ dx: 0, dy: 0.5 });
  });

  it('keeps the sideways direction', () => {
    expect(addWheel(none, wheel(200, 0))).to.deep.equal({ dx: 2, dy: 0 });
  });

  it('reads deltas given in lines or pages', () => {
    expect(addWheel(none, wheel(0, -3, 1))).to.deep.equal({ dx: 0, dy: 1 });
    expect(addWheel(none, wheel(0, -1, 2))).to.deep.equal({ dx: 0, dy: 3 });
  });

  it('adds up the events of one frame, up to what one message can carry', () => {
    const two = addWheel(addWheel(none, wheel(0, 100)), wheel(0, 100));
    expect(two).to.deep.equal({ dx: 0, dy: -2 });
    expect(addWheel(none, wheel(-90000, 90000))).to.deep.equal({ dx: -16, dy: -16 });
  });
});
