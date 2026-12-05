// Devices held by AI agents (MCP) and SDK clients (ADR-0030), in words. No React and no network.

export interface SdkLeaseSummary {
  leaseId: string;
  state: 'waiting' | 'granted';
  createdBy: { type: string; id: string };
  /** True for an agent's lease taken through `/xenon/mcp`. */
  heartbeatFree: boolean;
  /** Epoch milliseconds. */
  expiresAt: number | null;
  /** Epoch milliseconds, while waiting. */
  waitUntil: number | null;
  reason: string | null;
  devices: { udid: string; host: string; name: string | null; platform: string | null }[];
}

export const leaseKindLabel = (l: SdkLeaseSummary): 'Agent (MCP)' | 'SDK' =>
  l.heartbeatFree ? 'Agent (MCP)' : 'SDK';

const span = (ms: number): string => {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
};

/** Where the lease stands now: waiting and until when, how long is left, or ended. */
export function leaseStateText(l: SdkLeaseSummary, now: number): string {
  if (l.state === 'waiting') {
    return l.waitUntil && l.waitUntil > now
      ? `Waiting for a device, gives up in ${span(l.waitUntil - now)}`
      : 'Waiting for a device';
  }
  if (l.expiresAt === null) return 'Holding its devices';
  if (l.expiresAt <= now) return 'Ended';
  return `Holding its devices, ${span(l.expiresAt - now)} left`;
}
