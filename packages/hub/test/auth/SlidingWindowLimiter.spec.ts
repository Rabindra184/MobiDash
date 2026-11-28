import { expect } from 'chai';
import { SlidingWindowLimiter } from '../../src/auth/SlidingWindowLimiter';

describe('SlidingWindowLimiter', () => {
  it('allows `limit` events per key in any window and says when the next one may come', () => {
    let now = 1_000;
    const w = new SlidingWindowLimiter({ limit: 3, windowMs: 60_000, now: () => now });
    for (let i = 0; i < 3; i++) {
      expect(w.take('a').allowed).to.equal(true);
      now += 10_000;
    }
    const refused = w.take('a');
    expect(refused.allowed).to.equal(false);
    // The first event (at 1 000) leaves the window at 61 000; it is 31 000 now.
    expect(refused.retryAfterMs).to.equal(30_000);
    // Another key has its own count.
    expect(w.take('b').allowed).to.equal(true);
    now = 61_001;
    expect(w.take('a').allowed).to.equal(true);
    expect(w.take('a').allowed).to.equal(false);
  });

  it('a refused event does not count', () => {
    let now = 0;
    const w = new SlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: () => now });
    expect(w.take('a').allowed).to.equal(true);
    for (let i = 0; i < 10; i++) expect(w.take('a').allowed).to.equal(false);
    now = 1_001;
    expect(w.take('a').allowed).to.equal(true);
  });

  it('tracks at most maxKeys keys, evicting the least recently used', () => {
    const w = new SlidingWindowLimiter({ limit: 1, windowMs: 60_000, maxKeys: 2, now: () => 0 });
    w.take('a');
    w.take('b');
    w.take('c'); // evicts a
    expect(w.size()).to.equal(2);
    expect(w.take('a').allowed).to.equal(true);
    // b was evicted by a; c is still counted.
    expect(w.take('c').allowed).to.equal(false);
  });
});
