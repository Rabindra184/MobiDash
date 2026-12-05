import { expect } from 'chai';
import { videoFeed } from '../../web/src/videoFeed';

class FakeDecoder {
  state = 'unconfigured';
  decoded: { type: string; length: number }[] = [];
  error: () => void;
  throwOn: 'configure' | 'decode' | null;
  constructor(error: () => void, throwOn: 'configure' | 'decode' | null) {
    this.error = error;
    this.throwOn = throwOn;
  }
  configure() {
    if (this.throwOn === 'configure') throw new Error('unsupported');
    this.state = 'configured';
  }
  decode(chunk: { type: string; length: number }) {
    if (this.throwOn === 'decode') throw new Error('bad chunk');
    if (this.state !== 'configured') throw new Error('InvalidStateError');
    this.decoded.push(chunk);
  }
  close() {
    this.state = 'closed';
  }
  /** As a browser does: the decoder is closed, then told. */
  fail() {
    this.state = 'closed';
    this.error();
  }
}

const CONFIG = 1;
const KEY = 2;
const DELTA = 0;

function open(throwOn: 'configure' | 'decode' | null = null) {
  const decoders: FakeDecoder[] = [];
  /** What was said and how the socket was closed, in order. */
  const did: (string | number)[] = [];
  const feed = videoFeed({
    decoder: (onError) => {
      const decoder = new FakeDecoder(onError, throwOn);
      decoders.push(decoder);
      return decoder;
    },
    chunk: (key, _pts, data) => ({ type: key ? 'key' : 'delta', length: data.length }),
    say: (m) => did.push(m.message),
    socket: { close: (code) => did.push(code) },
  });
  const send = (flags: number) => feed.push(flags, 0, new Uint8Array([0, 0, 0, 1]));
  return { feed, send, decoders, did };
}

const GAVE_UP = ['The video could not be decoded', 4000];

describe('dashboard: the video fed to a live screen decoder', () => {
  it('starts at a keyframe, which carries the configuration', () => {
    const s = open();
    s.send(CONFIG);
    s.send(DELTA);
    s.send(KEY);
    s.send(DELTA);
    expect(s.decoders[0].decoded).to.deep.equal([
      { type: 'key', length: 8 },
      { type: 'delta', length: 4 },
    ]);
  });

  it('says a decoder failed and then closes the socket, once, and takes no more frames', () => {
    const s = open();
    s.send(CONFIG);
    s.send(KEY);
    s.decoders[0].fail();
    s.decoders[0].error();
    expect(() => s.send(DELTA)).not.to.throw();
    s.send(CONFIG);
    s.send(KEY);
    expect(s.decoders).to.have.length(1);
    expect(s.did).to.deep.equal(GAVE_UP);
  });

  for (const step of ['configure', 'decode'] as const) {
    it(`reports a ${step} that throws the same way`, () => {
      const s = open(step);
      s.send(CONFIG);
      expect(() => s.send(KEY)).not.to.throw();
      s.send(KEY);
      expect(s.did).to.deep.equal(GAVE_UP);
    });
  }

  it('says nothing of an error after the screen closed it', () => {
    const s = open();
    s.send(CONFIG);
    s.feed.close();
    s.decoders[0].error();
    expect(s.decoders[0].state).to.equal('closed');
    expect(s.did).to.deep.equal([]);
  });
});
