/**
 * A device's time split into shares (docs/adr/0033): one timeline carries its lifecycle and its
 * connection state, and every moment of the time the device was known falls in exactly one share.
 */

export const SHARES = [
  'maintenance',
  'quarantined',
  'offline',
  'inUse',
  'reserved',
  'cleanup',
  'available',
  'preparing',
] as const;
export type Share = (typeof SHARES)[number];
export type Shares = Record<Share, number>;

export interface StateChange {
  at: Date;
  kind: 'lifecycle' | 'connection';
  to: string;
}

/** Which share a moment with these states falls in. */
export function shareOf(lifecycle: string | null, connection: string | null): Share {
  if (lifecycle === 'MAINTENANCE') return 'maintenance';
  if (lifecycle === 'QUARANTINED') return 'quarantined';
  if (connection !== 'CONNECTED') return 'offline';
  switch (lifecycle) {
    case 'LEASED':
    case 'EXECUTING':
      return 'inUse';
    case 'RESERVED':
      return 'reserved';
    case 'CLEANUP':
      return 'cleanup';
    case 'AVAILABLE':
      return 'available';
    default:
      return 'preparing';
  }
}

export const emptyShares = (): Shares => Object.fromEntries(SHARES.map((s) => [s, 0])) as Shares;

/**
 * Milliseconds per share between `from` and `to`. `initial` are the states in force at `from`
 * (the last change before it); `changes` are those after it, in any order. Time before the device
 * is first known (no initial state, before its first change) belongs to no share.
 */
export function splitTime(
  from: Date,
  to: Date,
  initial: { lifecycle: string | null; connection: string | null },
  changes: StateChange[],
): { shares: Shares; knownMs: number } {
  const shares = emptyShares();
  let lifecycle = initial.lifecycle;
  let connection = initial.connection;
  let known = lifecycle !== null || connection !== null;
  let cursor = from.getTime();
  const end = to.getTime();
  const ordered = changes
    .filter((c) => c.at.getTime() >= cursor && c.at.getTime() <= end)
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const close = (until: number) => {
    if (known && until > cursor) shares[shareOf(lifecycle, connection)] += until - cursor;
    cursor = Math.max(cursor, until);
  };
  for (const change of ordered) {
    close(change.at.getTime());
    if (change.kind === 'lifecycle') lifecycle = change.to;
    else connection = change.to;
    known = true;
  }
  close(end);
  const knownMs = SHARES.reduce((sum, s) => sum + shares[s], 0);
  return { shares, knownMs };
}

/** Utilisation and availability as fractions of the known time; null when nothing is known. */
export function ratiosOf(shares: Shares, knownMs: number) {
  if (knownMs <= 0) return { utilisation: null, availability: null };
  const down = shares.offline + shares.maintenance + shares.quarantined;
  return {
    utilisation: round(shares.inUse / knownMs),
    availability: round(1 - down / knownMs),
  };
}

const round = (x: number) => Math.round(x * 10_000) / 10_000;
