import { normalizeEmail } from './passwords';

const WINDOW_MS = 15 * 60_000;
const EMAIL_LIMIT = 5;
const IP_LIMIT = 20;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
/** Hard cap on tracked emails and addresses together. */
const DEFAULT_MAX_ENTRIES = 50_000;

/**
 * What `begin` counted for one admitted attempt; `end` gives back exactly that, once. Kept on the
 * attempt so a key that becomes tracked (or untracked) in between cannot skew the counters.
 */
export interface AttemptTicket {
  readonly keys: readonly string[];
  readonly overflow: boolean;
  ended: boolean;
}

export interface Gate {
  allowed: boolean;
  retryAfterMs: number;
  /** Present only when `begin` admitted the attempt; pass it to `end`. */
  ticket?: AttemptTicket;
}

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
 * is never evicted. When every tracked entry is blocked, failures of untracked keys are counted in
 * one shared overflow entry (escalating like an address), which `check` and `begin` consult for
 * any key without an entry of its own: untracked keys are throttled together instead of not at
 * all, and a key that never failed is only affected once overflow failures have piled up.
 */
export class LoginRateLimiter {
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  /** Attempts admitted by `begin` and not yet ended, per email and address. */
  private readonly inFlight = new Map<string, number>();
  private lastSweep: number;
  private readonly maxEntries: number;
  /** Failures of keys that could not be tracked because the map was full of blocked entries. */
  private overflow: Entry | null = null;
  /** The map was found full of blocked entries; no rescan before this time (earliest unblock). */
  private saturatedUntil = 0;
  /** Attempts in flight that counted against the overflow entry. */
  private overflowInFlight = 0;

  private readonly emailLimit: number;

  constructor(opts: { now?: () => number; maxEntries?: number; emailLimit?: number } = {}) {
    this.emailLimit = opts.emailLimit ?? EMAIL_LIMIT;
    this.now = opts.now ?? Date.now;
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.lastSweep = this.now();
  }

  check(email: string, ip: string): Gate {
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
   * they finish. Every admitted attempt must be closed with `end(gate.ticket)`, whatever its
   * outcome.
   *
   * While the map is full (or the overflow entry is live), a key without an entry of its own may
   * have its failure counted in the overflow, so its attempt also needs room there: at most
   * `max(1, 20 - overflow failures)` such attempts in flight across all untracked keys.
   */
  begin(email: string, ip: string): Gate {
    const gate = this.check(email, ip);
    if (!gate.allowed) return gate;
    const now = this.now();
    const e = emailKey(email);
    const i = ipKey(ip);
    if (!this.hasRoom(e, this.emailLimit, now) || !this.hasRoom(i, IP_LIMIT, now)) {
      return { allowed: false, retryAfterMs: BASE_DELAY_MS };
    }
    const overflow =
      (!this.isTracked(e, now) || !this.isTracked(i, now)) && this.overflowMayApply(now);
    if (overflow) {
      const failures = this.overflow && !expired(this.overflow, now) ? this.overflow.failures : 0;
      if (this.overflowInFlight >= Math.max(1, IP_LIMIT - failures)) {
        return { allowed: false, retryAfterMs: BASE_DELAY_MS };
      }
      this.overflowInFlight++;
    }
    this.inFlight.set(e, (this.inFlight.get(e) ?? 0) + 1);
    this.inFlight.set(i, (this.inFlight.get(i) ?? 0) + 1);
    return { ...gate, ticket: { keys: [e, i], overflow, ended: false } };
  }

  /** Closes an attempt admitted by `begin`; record its failure or success first. Idempotent. */
  end(ticket: AttemptTicket | undefined): void {
    if (!ticket || ticket.ended) return;
    ticket.ended = true;
    for (const key of ticket.keys) {
      const left = (this.inFlight.get(key) ?? 0) - 1;
      if (left > 0) this.inFlight.set(key, left);
      else this.inFlight.delete(key);
    }
    if (ticket.overflow) this.overflowInFlight = Math.max(0, this.overflowInFlight - 1);
  }

  recordFailure(email: string, ip: string): void {
    const now = this.now();
    this.sweep(now);
    const trackedEmail = this.fail(emailKey(email), this.emailLimit, now);
    const trackedIp = this.fail(ipKey(ip), IP_LIMIT, now);
    // One attempt counts once in the overflow, however many of its keys went untracked.
    if (!trackedEmail || !trackedIp) this.failOverflow(now);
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

  /** A key's own block; a key with no live entry of its own is judged by the overflow entry. */
  private isTracked(key: string, now: number): boolean {
    const e = this.entries.get(key);
    return e !== undefined && !expired(e, now);
  }

  /** Whether a new key's failure might land in the overflow entry: the map is full, or it is live. */
  private overflowMayApply(now: number): boolean {
    return (
      this.entries.size >= this.maxEntries ||
      (this.overflow !== null && !expired(this.overflow, now))
    );
  }

  private blockedUntil(key: string, now: number): number {
    const own = this.entries.get(key);
    const e = own && !expired(own, now) ? own : this.overflow;
    return e && e.blockedUntil > now ? e.blockedUntil : 0;
  }

  /** Counts a failure against `key`; false when the key could not be tracked (map saturated). */
  private fail(key: string, limit: number, now: number): boolean {
    let e = this.entries.get(key);
    if (e && expired(e, now)) e = undefined;
    if (!e) {
      if (!this.entries.has(key) && !this.makeRoom(now)) return false;
      e = { failures: 0, lastFailureAt: now, blockedUntil: 0 };
    }
    escalate(e, limit, now);
    // Re-inserting keeps the Map ordered by last failure, oldest first.
    this.entries.delete(key);
    this.entries.set(key, e);
    return true;
  }

  private failOverflow(now: number): void {
    if (!this.overflow || expired(this.overflow, now)) {
      this.overflow = { failures: 0, lastFailureAt: now, blockedUntil: 0 };
    }
    escalate(this.overflow, IP_LIMIT, now);
  }

  /**
   * Frees one slot when the cap is reached by evicting the oldest entry that is not blocked.
   * Blocked entries met on the way move to the back, so each is passed over at most once per
   * cycle: amortised O(1). False when every entry is blocked.
   */
  private makeRoom(now: number): boolean {
    if (this.entries.size < this.maxEntries) return true;
    // Found full of blocked entries earlier: none can be evicted before the earliest unblocks.
    if (now < this.saturatedUntil) return false;
    let budget = this.entries.size;
    let earliestUnblock = Infinity;
    while (this.entries.size >= this.maxEntries) {
      if (budget-- <= 0) {
        this.saturatedUntil = earliestUnblock;
        return false;
      }
      const oldest = this.entries.keys().next();
      if (oldest.done) return true;
      const key = oldest.value;
      const e = this.entries.get(key)!;
      this.entries.delete(key);
      if (e.blockedUntil > now) {
        this.entries.set(key, e);
        earliestUnblock = Math.min(earliestUnblock, e.blockedUntil);
      }
    }
    return true;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const [key, e] of this.entries) {
      if (expired(e, now)) this.entries.delete(key);
    }
    if (this.overflow && expired(this.overflow, now)) this.overflow = null;
  }
}

/** One more failure; from the `limit`th on, blocks for a delay doubling from 1 s up to 15 min. */
function escalate(e: Entry, limit: number, now: number): void {
  e.failures++;
  e.lastFailureAt = now;
  if (e.failures >= limit) {
    const doublings = Math.min(e.failures - limit, 30);
    e.blockedUntil = now + Math.min(BASE_DELAY_MS * 2 ** doublings, MAX_DELAY_MS);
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
