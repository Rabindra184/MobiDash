import { expect } from 'chai';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';

const MIN = 60_000;

function limiter() {
  let now = 1_000_000;
  const l = new LoginRateLimiter({ now: () => now });
  return { l, advance: (ms: number) => (now += ms) };
}

describe('LoginRateLimiter', () => {
  it('allows the first five failures for an email, then blocks the sixth attempt', () => {
    const { l } = limiter();
    for (let i = 0; i < 5; i++) {
      expect(l.check('a@example.com', '10.0.0.1').allowed, `attempt ${i + 1}`).to.equal(true);
      l.recordFailure('a@example.com', '10.0.0.1');
    }
    const sixth = l.check('a@example.com', '10.0.0.1');
    expect(sixth.allowed).to.equal(false);
    expect(sixth.retryAfterMs).to.equal(1_000);
  });

  it('doubles the delay with every further failure, up to 15 minutes', () => {
    const { l, advance } = limiter();
    const delays: number[] = [];
    for (let i = 0; i < 20; i++) {
      l.recordFailure('a@example.com', `10.0.0.${i}`);
      const c = l.check('a@example.com', '10.0.0.99');
      delays.push(c.allowed ? 0 : c.retryAfterMs);
      advance(c.retryAfterMs);
    }
    expect(delays.slice(0, 4)).to.deep.equal([0, 0, 0, 0]);
    expect(delays.slice(4, 9)).to.deep.equal([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(Math.max(...delays)).to.equal(15 * MIN);
    expect(delays[19]).to.equal(15 * MIN);
  });

  it('allows again once the delay has passed', () => {
    const { l, advance } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure('a@example.com', '10.0.0.1');
    expect(l.check('a@example.com', '10.0.0.1').allowed).to.equal(false);
    advance(999);
    expect(l.check('a@example.com', '10.0.0.1').retryAfterMs).to.equal(1);
    advance(1);
    expect(l.check('a@example.com', '10.0.0.1').allowed).to.equal(true);
  });

  it('treats emails case-insensitively and counts them apart from each other', () => {
    const { l } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure(' A@Example.com ', '10.0.0.1');
    expect(l.check('a@example.com', '10.0.0.2').allowed).to.equal(false);
    expect(l.check('b@example.com', '10.0.0.1').allowed).to.equal(true);
  });

  it('blocks an IP after twenty failures across different emails', () => {
    const { l } = limiter();
    for (let i = 0; i < 19; i++) l.recordFailure(`u${i}@example.com`, '10.0.0.1');
    expect(l.check('new@example.com', '10.0.0.1').allowed).to.equal(true);
    l.recordFailure('u19@example.com', '10.0.0.1');
    const c = l.check('new@example.com', '10.0.0.1');
    expect(c.allowed).to.equal(false);
    expect(c.retryAfterMs).to.equal(1_000);
    expect(l.check('new@example.com', '10.0.0.2').allowed).to.equal(true);
  });

  it('forgets failures after 15 quiet minutes', () => {
    const { l, advance } = limiter();
    for (let i = 0; i < 4; i++) l.recordFailure('a@example.com', '10.0.0.1');
    advance(15 * MIN + 1);
    l.recordFailure('a@example.com', '10.0.0.1');
    expect(l.check('a@example.com', '10.0.0.1').allowed).to.equal(true);
  });

  it('clears the email count on success', () => {
    const { l } = limiter();
    for (let i = 0; i < 4; i++) l.recordFailure('a@example.com', '10.0.0.1');
    l.recordSuccess('a@example.com', '10.0.0.1');
    l.recordFailure('a@example.com', '10.0.0.1');
    expect(l.check('a@example.com', '10.0.0.1').allowed).to.equal(true);
  });

  it('keeps its memory bounded', () => {
    const { l, advance } = limiter();
    for (let i = 0; i < 1_000; i++)
      l.recordFailure(`u${i}@example.com`, `10.0.${i >> 8}.${i & 255}`);
    expect(l.size()).to.be.greaterThan(0);
    advance(16 * MIN);
    l.recordFailure('late@example.com', '10.9.9.9');
    expect(l.size()).to.equal(2);
  });

  it('holds the 15-minute cap: a retry just after a cap block is blocked for 15 minutes again', () => {
    const { l, advance } = limiter();
    // Fail at every opportunity until the delay reaches the cap.
    let delay = 0;
    for (let i = 0; i < 30 && delay < 15 * MIN; i++) {
      l.recordFailure('a@example.com', `10.0.0.${i}`);
      delay = l.check('a@example.com', '10.9.9.9').retryAfterMs;
      advance(delay);
    }
    expect(delay).to.equal(15 * MIN);
    for (let round = 0; round < 3; round++) {
      advance(1); // just after the cap block ends
      expect(l.check('a@example.com', '10.9.9.9').allowed).to.equal(true);
      l.recordFailure('a@example.com', `10.1.0.${round}`);
      expect(l.check('a@example.com', '10.9.9.9').retryAfterMs, `round ${round}`).to.equal(
        15 * MIN,
      );
      advance(15 * MIN);
    }
  });

  it('measures the quiet 15 minutes from the end of a block', () => {
    const { l, advance } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure('a@example.com', `10.0.0.${i}`);
    l.recordFailure('a@example.com', '10.0.0.9'); // 6th: blocked 2 s
    advance(15 * MIN + 1); // over 15 min since the last failure, under 15 since the block ended
    l.recordFailure('a@example.com', '10.0.0.8');
    expect(l.check('a@example.com', '10.9.9.9').retryAfterMs).to.equal(4_000);
    advance(4_000 + 15 * MIN + 1);
    l.recordFailure('a@example.com', '10.0.0.7');
    expect(l.check('a@example.com', '10.9.9.9').allowed).to.equal(true);
  });

  it('never tracks more than its cap, and a flood never evicts a blocked entry', () => {
    // The clock stands still, so the victim's 1 s block lasts through the whole flood.
    const now = 1_000_000;
    const l = new LoginRateLimiter({ now: () => now, maxEntries: 100 });
    for (let i = 0; i < 5; i++) l.recordFailure('victim@example.com', `10.0.0.${i}`);
    expect(l.check('victim@example.com', '10.9.9.9').allowed).to.equal(false);
    for (let i = 0; i < 5_000; i++) {
      l.recordFailure(
        `flood${i}@example.com`,
        `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`,
      );
      expect(l.size()).to.be.at.most(100);
    }
    expect(l.check('victim@example.com', '10.9.9.9').allowed).to.equal(false);
  });

  describe('when the cap is full of blocked entries', () => {
    /** maxEntries 4, filled by two emails and two addresses that are all blocked; the clock stands still. */
    function saturated() {
      const now = 1_000_000;
      const l = new LoginRateLimiter({ now: () => now, maxEntries: 4 });
      for (const k of [0, 1]) {
        for (let i = 0; i < 20; i++) l.recordFailure(`victim${k}@example.com`, `10.0.0.${k}`);
      }
      expect(l.size()).to.equal(4);
      for (const k of [0, 1]) {
        expect(l.check(`victim${k}@example.com`, '10.9.9.9').allowed).to.equal(false);
        expect(l.check('x@example.com', `10.0.0.${k}`).allowed).to.equal(false);
      }
      return l;
    }

    it('throttles untracked keys together through a shared overflow count', () => {
      const l = saturated();
      for (let i = 0; i < 20; i++) {
        expect(l.check('target@example.com', '192.0.2.1').allowed, `attempt ${i + 1}`).to.equal(
          true,
        );
        l.recordFailure('target@example.com', '192.0.2.1');
        expect(l.size()).to.equal(4);
      }
      const blocked = l.check('target@example.com', '192.0.2.1');
      expect(blocked.allowed).to.equal(false);
      expect(blocked.retryAfterMs).to.equal(1_000);
      expect(l.begin('target@example.com', '192.0.2.1').allowed).to.equal(false);
      // A fresh attacker address is untracked too, so it shares the block.
      expect(l.check('target@example.com', '198.51.100.9').allowed).to.equal(false);
    });

    it('admits a parallel burst over untracked keys only up to the overflow allowance', () => {
      const l = saturated();
      const gates = Array.from({ length: 1_000 }, (_, i) =>
        l.begin(`burst${i}@example.com`, `192.0.${i >> 8}.${i & 255}`),
      );
      expect(gates.filter((g) => g.allowed)).to.have.length(20);
    });

    it('shrinks the parallel allowance as overflow failures pile up', () => {
      const l = saturated();
      for (let i = 0; i < 19; i++) l.recordFailure(`spray${i}@example.com`, `192.0.2.${i}`);
      const gates = Array.from({ length: 50 }, (_, i) =>
        l.begin(`burst${i}@example.com`, `198.51.100.${i}`),
      );
      expect(gates.filter((g) => g.allowed)).to.have.length(1);
    });

    it('gives the overflow slot back exactly once, even if end is called twice', () => {
      const l = saturated();
      const gates = Array.from({ length: 20 }, (_, i) =>
        l.begin(`burst${i}@example.com`, `192.0.2.${i}`),
      );
      expect(gates.every((g) => g.allowed && g.ticket?.overflow)).to.equal(true);
      expect(l.begin('late@example.com', '192.0.3.1').allowed).to.equal(false);
      l.end(gates[0].ticket);
      l.end(gates[0].ticket);
      l.end(undefined);
      const again = Array.from({ length: 5 }, (_, i) =>
        l.begin(`again${i}@example.com`, `192.0.4.${i}`),
      );
      expect(again.filter((g) => g.allowed)).to.have.length(1);
      for (const g of [...gates, ...again]) l.end(g.ticket);
      const fresh = Array.from({ length: 30 }, (_, i) =>
        l.begin(`fresh${i}@example.com`, `192.0.5.${i}`),
      );
      expect(fresh.filter((g) => g.allowed)).to.have.length(20);
    });

    it('does not throttle untracked keys together while the map has room', () => {
      const { l } = limiter();
      const gates = Array.from({ length: 200 }, (_, i) =>
        l.begin(`user${i}@example.com`, `10.1.${i >> 8}.${i & 255}`),
      );
      expect(gates.every((g) => g.allowed && g.ticket && !g.ticket.overflow)).to.equal(true);
    });

    it('admits a never-failed email until overflow failures have piled up', () => {
      const l = saturated();
      for (let i = 0; i < 19; i++) l.recordFailure(`spray${i}@example.com`, `192.0.2.${i}`);
      expect(l.check('innocent@example.com', '203.0.113.5').allowed).to.equal(true);
      l.recordFailure('spray19@example.com', '192.0.2.19');
      expect(l.check('innocent@example.com', '203.0.113.5').allowed).to.equal(false);
      // Tracked keys are judged by their own entries, not the overflow.
      expect(l.check('victim0@example.com', '10.0.0.0').retryAfterMs).to.be.greaterThan(1_000);
    });
  });

  describe('attempts in flight (begin/end)', () => {
    it('admits only as many parallel attempts as failures remain before a block', () => {
      const { l } = limiter();
      l.recordFailure('a@example.com', '10.0.0.1');
      const gates = Array.from({ length: 8 }, () => l.begin('a@example.com', '10.0.0.1'));
      expect(gates.filter((g) => g.allowed)).to.have.length(4);
      expect(gates[4]).to.deep.equal({ allowed: false, retryAfterMs: 1_000 });
    });

    it('frees the slot when an attempt ends', () => {
      const { l } = limiter();
      for (let i = 0; i < 4; i++) l.recordFailure('a@example.com', '10.0.0.1');
      const first = l.begin('a@example.com', '10.0.0.1');
      expect(first.allowed).to.equal(true);
      expect(l.begin('a@example.com', '10.0.0.1').allowed).to.equal(false);
      l.recordSuccess('a@example.com', '10.0.0.1');
      l.end(first.ticket);
      expect(l.begin('a@example.com', '10.0.0.1').allowed).to.equal(true);
    });

    it('lets one attempt at a time through once a block has passed', () => {
      const { l, advance } = limiter();
      for (let i = 0; i < 5; i++) l.recordFailure('a@example.com', '10.0.0.1');
      expect(l.begin('a@example.com', '10.0.0.1').allowed).to.equal(false);
      advance(1_000);
      const one = l.begin('a@example.com', '10.0.0.1');
      expect(one.allowed).to.equal(true);
      expect(l.begin('a@example.com', '10.0.0.1').allowed).to.equal(false);
      l.recordFailure('a@example.com', '10.0.0.1');
      l.end(one.ticket);
      expect(l.begin('a@example.com', '10.0.0.1')).to.deep.equal({
        allowed: false,
        retryAfterMs: 2_000,
      });
    });

    it('caps parallel attempts from one address at twenty', () => {
      const { l } = limiter();
      const gates = Array.from({ length: 25 }, (_, i) => l.begin(`u${i}@example.com`, '10.0.0.1'));
      expect(gates.filter((g) => g.allowed)).to.have.length(20);
    });
  });
});
