const DEFAULT_MAX_KEYS = 10_000;

/**
 * At most `limit` events per key in any `windowMs`, in the Hub process (one Hub today). It bounds
 * a rate, not failures: every event counts, and nothing escalates. At most `maxKeys` keys are
 * tracked; a new key evicts the one least recently used, whose count starts again.
 */
export class SlidingWindowLimiter {
  private readonly events = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }) {
    this.limit = Math.max(1, opts.limit);
    this.windowMs = opts.windowMs;
    this.maxKeys = Math.max(1, opts.maxKeys ?? DEFAULT_MAX_KEYS);
    this.now = opts.now ?? Date.now;
  }

  /** Counts one event for `key` when there is room; otherwise says when there will be. */
  take(key: string): { allowed: boolean; retryAfterMs: number } {
    const now = this.now();
    const since = now - this.windowMs;
    const kept = (this.events.get(key) ?? []).filter((t) => t > since);
    if (kept.length >= this.limit) {
      this.events.set(key, kept);
      return { allowed: false, retryAfterMs: Math.max(1, kept[0] - since) };
    }
    kept.push(now);
    // Re-inserted, so the Map stays ordered by last use and the first key is the one to evict.
    this.events.delete(key);
    if (this.events.size >= this.maxKeys) {
      const oldest = this.events.keys().next();
      if (!oldest.done) this.events.delete(oldest.value);
    }
    this.events.set(key, kept);
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Keys currently tracked; for tests. */
  size(): number {
    return this.events.size;
  }
}
