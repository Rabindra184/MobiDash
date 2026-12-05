// Private-network tunnels (ADR-0025): the allowlist from loosely typed text, the client command
// to run, and a tunnel's state in words. No React and no network; the Hub checks hosts again.

export interface NetworkTunnel {
  id: string;
  name: string;
  /** Canonical `host:port` allowlist entries. */
  hosts: string[];
  createdBy: { type: string; id: string };
  /** Whether the tester's client is attached. */
  connected: boolean;
  state: 'open' | 'expired' | 'closed';
  expiresAt: string;
  closedAt: string | null;
  closedReason: string | null;
  createdAt: string;
}

const HOST = /^(\*|\*\.[A-Za-z0-9.-]+|[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])$/;
const PORT = /^(\*|[0-9]{1,5})$/;

/** `host:port` entries from text split on newlines, commas and spaces, or the first problem. */
export function parseHosts(text: string): { hosts: string[] } | { error: string } {
  const entries = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  if (entries.length === 0) return { error: 'Add at least one host:port the phone may reach.' };
  if (entries.length > 64) return { error: 'A tunnel allows at most 64 entries.' };
  for (const e of entries) {
    const at = e.lastIndexOf(':');
    if (at <= 0) return { error: `${e} needs a port, e.g. ${e}:443 (or ${e}:* for any).` };
    const host = e.slice(0, at);
    const port = e.slice(at + 1);
    if (!HOST.test(host) || !PORT.test(port) || (port !== '*' && Number(port) > 65535)) {
      return {
        error: `${e} is not host:port (the host exact, *.suffix or *; the port a number or *).`,
      };
    }
  }
  return { hosts: entries };
}

/**
 * The client command for this tunnel, as `packages/tunnel/README.md` runs it from a checkout
 * (`xenon-tunnel` where the package is installed). The key comes from `XENON_API_KEY` in
 * the tester's shell and is never put in the command.
 */
export function tunnelCommand(hubUrl: string, t: NetworkTunnel): string {
  const allow = t.hosts.map((h) => ` \\\n  --allow ${h}`).join('');
  return `XENON_API_KEY=<your key> node packages/tunnel/dist/cli.js --hub ${hubUrl} --tunnel ${t.id}${allow}`;
}

/** When an open tunnel ends, from now: `in 23 h`, `in 5 min`, `in under a minute`. */
export function endsIn(expiresAt: string, now: number): string {
  const s = Math.floor((new Date(expiresAt).getTime() - now) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return 'in under a minute';
  if (s < 3600) return `in ${Math.floor(s / 60)} min`;
  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
  return `in ${Math.floor(s / 86400)} d`;
}

export function tunnelStateLabel(t: NetworkTunnel): string {
  if (t.state === 'open')
    return t.connected ? 'Open, client attached' : 'Open, waiting for the client';
  if (t.state === 'expired') return 'Expired';
  return t.closedReason ? `Closed: ${t.closedReason}` : 'Closed';
}
