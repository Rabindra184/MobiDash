/** What a load run measured, and what about it is a failure (docs/load-testing.md). */

export interface Latency {
  count: number;
  /** Milliseconds, nearest rank. */
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface LoadReport {
  seconds: number;
  granted: number;
  /** Sessions granted each second, over the whole run. */
  grantedPerSecond: number;
  /** Requests still queued when the client gave up waiting: expected with too few devices. */
  queuedTooLong: number;
  /** Answers that should not happen, by `<status> <call>`. */
  errors: Record<string, number>;
  grant: Latency;
  end: Latency;
  read: Latency;
  /** Times a client was told it holds a device another client still held. */
  doubleHeld: number;
  left: { activeLeases: number; waitingRequests: number; devicesNotAvailable: number };
  /** How long after the last client the lab took to be quiet again. */
  settledMs: number;
  /** The Hub process's resident memory. Reported, never judged. */
  rssMb: { first: number; max: number; last: number };
}

/**
 * Who the clients believe holds what. The database already allows one active lease per device;
 * this checks what the Hub told them.
 */
export class Holders {
  private readonly held = new Map<string, string>();

  /** False when someone else still holds the device. */
  take(device: string, session: string): boolean {
    const free = !this.held.has(device);
    this.held.set(device, session);
    return free;
  }

  give(device: string, session: string): void {
    if (this.held.get(device) === session) this.held.delete(device);
  }
}

export function latency(values: number[]): Latency {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted.length === 0 ? 0 : Math.round(sorted[Math.ceil((p / 100) * sorted.length) - 1]);
  return { count: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: at(100) };
}

export function problems(report: LoadReport): string[] {
  const found: string[] = [];
  const { activeLeases, waitingRequests, devicesNotAvailable } = report.left;
  if (report.granted === 0) found.push('no session was granted');
  for (const [what, times] of Object.entries(report.errors)) found.push(`${times} x ${what}`);
  if (report.doubleHeld > 0) {
    found.push(`a device was held by two sessions (seen ${report.doubleHeld} times)`);
  }
  if (activeLeases > 0) found.push(`${activeLeases} leases were still active after the run`);
  if (waitingRequests > 0) {
    found.push(`${waitingRequests} requests were still waiting after the run`);
  }
  if (devicesNotAvailable > 0) {
    found.push(`${devicesNotAvailable} devices did not come back to AVAILABLE`);
  }
  return found;
}
