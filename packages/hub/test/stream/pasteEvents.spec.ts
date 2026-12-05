import { expect } from 'chai';
import { toInputEvent } from '../../src/stream/StreamRelay';

describe('Pasted text on a stream (toInputEvent)', () => {
  it('translates a paste, emoji and other scripts included', () => {
    expect(toInputEvent({ t: 'paste', s: 'héllo 👋 नमस्ते' })).to.deep.equal({
      kind: 'paste',
      text: 'héllo 👋 नमस्ते',
    });
  });

  it('refuses a paste that is too long rather than pasting part of it', () => {
    expect(toInputEvent({ t: 'paste', s: 'a'.repeat(5000) })).not.to.equal(null);
    expect(toInputEvent({ t: 'paste', s: 'a'.repeat(5001) })).to.equal(null);
  });

  it('ignores an empty paste or one that is not text', () => {
    expect(toInputEvent({ t: 'paste', s: '' })).to.equal(null);
    expect(toInputEvent({ t: 'paste', s: 7 })).to.equal(null);
    expect(toInputEvent({ t: 'paste' })).to.equal(null);
  });
});
