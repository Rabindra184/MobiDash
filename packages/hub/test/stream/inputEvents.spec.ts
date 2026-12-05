import { expect } from 'chai';
import { toInputEvent } from '../../src/stream/StreamRelay';

describe('Stream input messages (toInputEvent)', () => {
  it('translates a wheel scroll', () => {
    expect(toInputEvent({ t: 'scroll', x: 10, y: 20, dx: 0.5, dy: -1 })).to.deep.equal({
      kind: 'scroll',
      x: 10,
      y: 20,
      dx: 0.5,
      dy: -1,
    });
  });

  it('keeps a scroll within what one event can carry', () => {
    expect(toInputEvent({ t: 'scroll', x: 1, y: 1, dx: 99, dy: -99 })).to.include({
      dx: 16,
      dy: -16,
    });
  });

  it('ignores a scroll that goes nowhere or is not numbers', () => {
    expect(toInputEvent({ t: 'scroll', x: 1, y: 1, dx: 0, dy: 0 })).to.equal(null);
    expect(toInputEvent({ t: 'scroll', x: 'a', y: 1, dx: 0, dy: 1 })).to.equal(null);
    expect(toInputEvent({ t: 'scroll', x: 1, y: 1, dy: 1 })).to.equal(null);
  });
});
