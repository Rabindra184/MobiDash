import { normalizeEmail } from './passwords';

const WINDOW_MS = 15 * 60_000;
const EMAIL_LIMIT = 5;
const IP_LIMIT = 20;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
/** Hard cap on tracked emails and addresses together. */
const DEFAULT_MAX_ENTRIES = 50_000;

interface Entry {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
}

/**
 * Brute-force protection for sign-in, in the Hub process (one Hub today). Failures are counted per
 * email and per client address; a count is forgotten after 15 quiet minutes, measured from the
 * later of the last failure and the end of its block (so the 15-minute cap holds: retrying as
 * soon as a cap block ends is blocked for 15 minutes again). From the 5th failure for an email,
 * or the 20th from an address, each further failure blocks sign-in for a delay that doubles from
 * 1 s up to 15 min.
 *
 * At most `maxEntries` emails and addresses are tracked. Entries sit in the Map in order of last
 * failure; a new one evicts the least recently failed entry that is not blocked. A blocked entry
 * is never evicted: when every tracked entry is blocked, the new failure is not tracked.
 */
export class LoginRateLimiter {
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  /** Attempts admitted by `begin` and not yet ended, per email and address. */
  private readonly inFlight = new Map<string, number>();
  private lastSweep: number;
  private readonly maxEntries: number;

  constructor(opts: { now?: () => number; maxEntries?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.lastSweep = this.now();
  }

  check(email: string, ip: string): { allowed: boolean; retryAfterMs: number } {
    const now = this.now();
    const until = Math.max(
      this.blockedUntil(emailKey(email), now),
      this.blockedUntil(ipKey(ip), now),
    );
    return until > now
      ? { allowed: false, retryAfterMs: until - now }
      : { allowed: true, retryAfterMs: 0 };
  }

  /**
   * `check`, and also admits the attempt as in flight, so a burst of parallel attempts cannot all
   * pass `check` before the first failure is recorded: attempts in flight count as failures until
   * they finish. Every admitted attempt must be closed with `end`, whatever its outcome.
   */
  begin(email: string, ip: string): { allowed: boolean; retryAfterMs: number } {
    const gate = this.check(email, ip);
    if (!gate.allowed) return gate;
    const now = this.now();
    const e = emailKey(email);
    const i = ipKey(ip);
    if (!this.hasRoom(e, EMAIL_LIMIT, now) || !this.hasRoom(i, IP_LIMIT, now)) {
      return { allowed: false, retryAfterMs: BASE_DELAY_MS };
    }
    this.inFlight.set(e, (this.inFlight.get(e) ?? 0) + 1);
    this.inFlight.set(i, (this.inFlight.get(i) ?? 0) + 1);
    return gate;
  }

  /** Closes an attempt admitted by `begin`; record its failure or success first. */
  end(email: string, ip: string): void {
    for (const key of [emailKey(email), ipKey(ip)]) {
      const left = (this.inFlight.get(key) ?? 0) - 1;
      if (left > 0) this.inFlight.set(key, left);
      else this.inFlight.delete(key);
    }
  }

  recordFailure(email: string, ip: string): void {
    const now = this.now();
    this.sweep(now);
    this.fail(emailKey(email), EMAIL_LIMIT, now);
    this.fail(ipKey(ip), IP_LIMIT, now);
  }

  /** Clears the email's count. The address keeps its count, so one known password cannot reset it. */
  recordSuccess(email: string, _ip: string): void {
    this.entries.delete(emailKey(email));
  }

  /** Emails and addresses currently tracked; for tests. */
  size(): number {
    return this.entries.size;
  }

  /**
   * Whether one more attempt may run now. Below the limit, as many may run as failures remain
   * before a block (the last of them sets it); at or past it, once the delay is over, one at a time.
   */
  private hasRoom(key: string, limit: number, now: number): boolean {
    const e = this.entries.get(key);
    const failures = e && !expired(e, now) ? e.failures : 0;
    return (this.inFlight.get(key) ?? 0) < Math.max(1, limit - failures);
  }

  private blockedUntil(key: string, now: number): number {
    const e = this.entries.get(key);
    return e && e.blockedUntil > now ? e.blockedUntil : 0;
  }

  private fail(key: string, limit: number, now: number): void {
    let e = this.entries.get(key);
    if (e && expired(e, now)) e = undefined;
    if (!e) {
      if (!this.entries.has(key) && !this.makeRoom(now)) return;
      e = { failures: 0, lastFailureAt: now, blockedUntil: 0 };
    }
    e.failures++;
    e.lastFailureAt = now;
    if (e.failures >= limit) {
      const doublings = Math.min(e.failures - limit, 30);
      e.blockedUntil = now + Math.min(BASE_DELAY_MS * 2 ** doublings, MAX_DELAY_MS);
    }
    // Re-inserting keeps the Map ordered by last failure, oldest first.
    this.entries.delete(key);
    this.entries.set(key, e);
  }

  /**
   * Frees one slot when the cap is reached by evicting the oldest entry that is not blocked.
   * Blocked entries met on the way move to the back, so each is passed over at most once per
   * cycle: amortised O(1). False when every entry is blocked.
   */
  private makeRoom(now: number): boolean {
    let budget = this.entries.size;
    while (this.entries.size >= this.maxEntries) {
      if (budget-- <= 0) return false;
      const oldest = this.entries.keys().next();
      if (oldest.done) return true;
      const key = oldest.value;
      const e = this.entries.get(key)!;
      this.entries.delete(key);
      if (e.blockedUntil > now) this.entries.set(key, e);
    }
    return true;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const [key, e] of this.entries) {
      if (expired(e, now)) this.entries.delete(key);
    }
  }
}

/** 15 quiet minutes have passed since the later of the last failure and the end of its block. */
function expired(e: Entry, now: number): boolean {
  return now - Math.max(e.lastFailureAt, e.blockedUntil) > WINDOW_MS;
}

function emailKey(email: string): string {
  return `e:${normalizeEmail(typeof email === 'string' ? email : '')}`;
}

function ipKey(ip: string): string {
  return `i:${ip ?? ''}`;
}
