// Devices held by AI agents (MCP) and SDK clients (ADR-0030): view only. Ending a lease needs its
// token, which only its holder has and the list never carries.

import { LoadError, Panel } from '../primitives';
import { fetchMembers, fetchSdkLeases, fetchServiceAccounts, useResource } from '../api';
import { useMe } from '../LoginGate';
import { leaseKindLabel, leaseStateText } from '../agentLeaseModel';
import { sectionStyle } from './Account';

export function AgentLeases() {
  const { can } = useMe();
  const people = can('members:manage');
  const leases = useResource(fetchSdkLeases, { pollMs: 10_000 });
  const members = useResource(fetchMembers, { pollMs: 0, enabled: people });
  const accounts = useResource(fetchServiceAccounts, { pollMs: 0, enabled: people });
  const now = Date.now();
  const holder = (a: { type: string; id: string }) => {
    if (a.type === 'user') {
      const p = members.data.find((m) => m.id === a.id);
      if (p) return p.name ?? p.email;
    } else if (a.type === 'service_account') {
      const s = accounts.data.find((x) => x.id === a.id);
      if (s) return `${s.name} (service account)`;
    }
    return `${a.type.replace('_', ' ')} ${a.id.slice(0, 8)}`;
  };

  return (
    <Panel
      title="Agent leases"
      subtitle={
        leases.loading
          ? 'Loading…'
          : 'Devices held by AI agents and SDK clients. A lease ends when its holder releases it or stops sending heartbeats.'
      }
      style={sectionStyle}
      noPad
    >
      {leases.error ? (
        <LoadError error={leases.error} />
      ) : leases.data.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
          No agent or SDK holds a device now.
        </div>
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Held by</th>
              <th scope="col">Kind</th>
              <th scope="col">Devices</th>
              <th scope="col">State</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {leases.data.map((l) => (
              <tr key={l.leaseId}>
                <td className="primary">{holder(l.createdBy)}</td>
                <td>{leaseKindLabel(l)}</td>
                <td>
                  {l.devices.length === 0 ? (
                    <span style={{ color: 'var(--text-muted)' }}>None yet</span>
                  ) : (
                    l.devices.map((d) => d.name ?? d.udid).join(', ')
                  )}
                </td>
                <td>{leaseStateText(l, now)}</td>
                <td>{l.reason ?? <span style={{ color: 'var(--text-muted)' }}>—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
