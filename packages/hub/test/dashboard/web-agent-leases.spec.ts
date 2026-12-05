import { expect } from 'chai';
import {
  leaseKindLabel,
  leaseStateText,
  type SdkLeaseSummary,
} from '../../web/src/agentLeaseModel';

const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const lease = (patch: Partial<SdkLeaseSummary> = {}): SdkLeaseSummary => ({
  leaseId: 'l1',
  state: 'granted',
  createdBy: { type: 'service_account', id: 'sa1' },
  heartbeatFree: false,
  expiresAt: NOW + 90 * 60_000,
  waitUntil: null,
  reason: null,
  devices: [],
  ...patch,
});

describe('dashboard: agent leases', () => {
  it('tells an agent lease taken through MCP from an SDK one', () => {
    expect(leaseKindLabel(lease({ heartbeatFree: true }))).to.equal('Agent (MCP)');
    expect(leaseKindLabel(lease())).to.equal('SDK');
  });

  it('says where a lease stands', () => {
    expect(leaseStateText(lease(), NOW)).to.equal('Holding its devices, 1 h 30 min left');
    expect(leaseStateText(lease({ expiresAt: NOW + 5 * 60_000 }), NOW)).to.contain('5 min left');
    expect(leaseStateText(lease({ expiresAt: NOW - 1 }), NOW)).to.equal('Ended');
    expect(leaseStateText(lease({ expiresAt: null }), NOW)).to.equal('Holding its devices');
    expect(
      leaseStateText(
        lease({ state: 'waiting', expiresAt: null, waitUntil: NOW + 2 * 60_000 }),
        NOW,
      ),
    ).to.equal('Waiting for a device, gives up in 2 min');
    expect(leaseStateText(lease({ state: 'waiting', expiresAt: null }), NOW)).to.equal(
      'Waiting for a device',
    );
  });
});
