import { normalizeEmail } from './passwords';

const WINDOW_MS = 15 * 60_000;
const EMAIL_LIMIT = 5;
const IP_LIMIT = 20;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
/** Above this many tracked emails and addresses a sweep runs on every failure. */
const SOFT_MAX_ENTRIES = 50_000;

interface Entry {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
}

/**
 * Brute-force protection for sign-in, in the Hub process (one Hub today). Failures are counted per
 * email and per client address; a count is forgotten after 15 minutes without a failure. From the
 * 5th failure for an email, or the 20th from an address, each further failure blocks sign-in for
 * a delay that doubles from 1 s up to 15 min.
 */
export class LoginRateLimiter {
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  private lastSweep: number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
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

  private blockedUntil(key: string, now: number): number {
    const e = this.entries.get(key);
    return e && e.blockedUntil > now ? e.blockedUntil : 0;
  }

  private fail(key: string, limit: number, now: number): void {
    let e = this.entries.get(key);
    if (!e || now - e.lastFailureAt > WINDOW_MS) {
      e = { failures: 0, lastFailureAt: now, blockedUntil: 0 };
      this.entries.set(key, e);
    }
    e.failures++;
    e.lastFailureAt = now;
    if (e.failures >= limit) {
      const doublings = Math.min(e.failures - limit, 30);
      e.blockedUntil = now + Math.min(BASE_DELAY_MS * 2 ** doublings, MAX_DELAY_MS);
    }
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS && this.entries.size < SOFT_MAX_ENTRIES) return;
    this.lastSweep = now;
    for (const [key, e] of this.entries) {
      if (now - e.lastFailureAt > WINDOW_MS && e.blockedUntil <= now) this.entries.delete(key);
    }
  }
}

function emailKey(email: string): string {
  return `e:${normalizeEmail(typeof email === 'string' ? email : '')}`;
}

function ipKey(ip: string): string {
  return `i:${ip ?? ''}`;
}
