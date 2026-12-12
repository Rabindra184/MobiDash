import { expect } from 'chai';
import { needsAttention } from '../../web/src/nodeModel';

describe('dashboard Nodes needing attention (web/src/nodeModel)', () => {
  const at = '2026-12-08T10:00:00Z';

  it('lists a Node that is offline or degraded', () => {
    expect(needsAttention({ status: 'offline' })).to.equal(true);
    expect(needsAttention({ status: 'degraded' })).to.equal(true);
    expect(needsAttention({ status: 'healthy' })).to.equal(false);
  });

  it('leaves out one that is offline on purpose (ADR-0063)', () => {
    expect(needsAttention({ status: 'offline', revoked_at: at })).to.equal(false);
    expect(needsAttention({ status: 'offline', drained_at: at })).to.equal(false);
  });

  it('still lists a draining Node that is degraded', () => {
    expect(needsAttention({ status: 'degraded', drained_at: at })).to.equal(true);
  });
});
