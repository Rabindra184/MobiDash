import { expect } from 'chai';
import { ratiosOf, shareOf, splitTime, SHARES } from '../../src/lab/utilisation';
import { nodeIsUp, NODE_STALE_MS } from '../../src/lab/LabService';

const H = 3_600_000;
const t0 = new Date('2026-11-20T00:00:00Z');
const at = (hours: number) => new Date(t0.getTime() + hours * H);
const sum = (shares: Record<string, number>) => SHARES.reduce((s, k) => s + shares[k], 0);

describe('Lab: how a device spent its time', () => {
  it('counts a phone as available only when it is AVAILABLE and connected', () => {
    expect(shareOf('AVAILABLE', 'CONNECTED')).to.equal('available');
    expect(shareOf('AVAILABLE', 'DISCONNECTED')).to.equal('offline');
    expect(shareOf('LEASED', 'NOT_READY')).to.equal('offline');
    expect(shareOf('MAINTENANCE', 'DISCONNECTED')).to.equal('maintenance');
    expect(shareOf('QUARANTINED', 'CONNECTED')).to.equal('quarantined');
    expect(shareOf('EXECUTING', 'CONNECTED')).to.equal('inUse');
    expect(shareOf('REGISTERED', 'CONNECTED')).to.equal('preparing');
  });

  it('splits a day into shares that add up to it, from both states on one timeline', () => {
    const { shares, knownMs } = splitTime(
      at(0),
      at(24),
      { lifecycle: 'AVAILABLE', connection: 'CONNECTED' },
      [
        { at: at(2), kind: 'lifecycle', to: 'LEASED' },
        { at: at(5), kind: 'lifecycle', to: 'CLEANUP' },
        { at: at(5.5), kind: 'lifecycle', to: 'AVAILABLE' },
        { at: at(10), kind: 'connection', to: 'DISCONNECTED' },
        { at: at(12), kind: 'connection', to: 'CONNECTED' },
        { at: at(20), kind: 'lifecycle', to: 'MAINTENANCE' },
      ],
    );
    expect(knownMs).to.equal(24 * H);
    expect(sum(shares)).to.equal(24 * H);
    expect(shares).to.include({
      inUse: 3 * H,
      cleanup: 0.5 * H,
      offline: 2 * H,
      maintenance: 4 * H,
    });
    expect(shares.available).to.equal(14.5 * H);
    expect(ratiosOf(shares, knownMs)).to.deep.equal({ utilisation: 0.125, availability: 0.75 });
  });

  it('counts nothing before a device was first known, and ignores changes outside the window', () => {
    const { shares, knownMs } = splitTime(at(0), at(10), { lifecycle: null, connection: null }, [
      { at: at(-5), kind: 'lifecycle', to: 'LEASED' },
      { at: at(4), kind: 'lifecycle', to: 'AVAILABLE' },
      { at: at(4), kind: 'connection', to: 'CONNECTED' },
      { at: at(11), kind: 'lifecycle', to: 'LEASED' },
    ]);
    expect(knownMs).to.equal(6 * H);
    expect(shares.available).to.equal(6 * H);
    expect(ratiosOf(shares, 0)).to.deep.equal({ utilisation: null, availability: null });
  });

  it('calls a Node up only when its row says so and it heartbeated lately', () => {
    const now = Date.now();
    expect(nodeIsUp({ status: 'ONLINE', lastHeartbeatAt: new Date(now - 1000) }, now)).to.equal(
      true,
    );
    expect(
      nodeIsUp({ status: 'ONLINE', lastHeartbeatAt: new Date(now - NODE_STALE_MS - 1) }, now),
    ).to.equal(false);
    expect(nodeIsUp({ status: 'OFFLINE', lastHeartbeatAt: new Date(now) }, now)).to.equal(false);
    expect(nodeIsUp({ status: 'ONLINE', lastHeartbeatAt: null }, now)).to.equal(false);
  });
});
