import { expect } from 'chai';
import { Holders, latency, problems, type LoadReport } from './report';

const CLEAN: LoadReport = {
  seconds: 10,
  granted: 50,
  grantedPerSecond: 5,
  queuedTooLong: 3,
  errors: {},
  grant: latency([1, 2, 3]),
  end: latency([1]),
  read: latency([1]),
  doubleHeld: 0,
  left: { activeLeases: 0, waitingRequests: 0, devicesNotAvailable: 0 },
  settledMs: 500,
  rssMb: { first: 100, max: 120, last: 110 },
};

describe('load report (test/load/report)', () => {
  it('gives the nearest-rank percentiles of what was measured', () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);

    expect(latency(values)).to.deep.equal({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
    expect(latency([])).to.deep.equal({ count: 0, p50: 0, p95: 0, p99: 0, max: 0 });
  });

  it('finds nothing wrong with a clean run, queue waits included', () => {
    expect(problems(CLEAN)).to.deep.equal([]);
  });

  it('names every way a run can fail', () => {
    const found = problems({
      ...CLEAN,
      granted: 0,
      errors: { '500 create': 2, 'network end': 1 },
      doubleHeld: 1,
      left: { activeLeases: 2, waitingRequests: 3, devicesNotAvailable: 4 },
    });

    expect(found).to.deep.equal([
      'no session was granted',
      '2 x 500 create',
      '1 x network end',
      'a device was held by two sessions (seen 1 times)',
      '2 leases were still active after the run',
      '3 requests were still waiting after the run',
      '4 devices did not come back to AVAILABLE',
    ]);
  });

  it('notices two clients told they hold one device at the same time', () => {
    const holders = new Holders();

    expect(holders.take('phone-1', 'a')).to.equal(true);
    expect(holders.take('phone-2', 'b')).to.equal(true);
    expect(holders.take('phone-1', 'c')).to.equal(false);

    // The first one giving up its claim late does not free the second one's.
    holders.give('phone-1', 'a');
    expect(holders.take('phone-1', 'd')).to.equal(false);
    holders.give('phone-1', 'd');
    expect(holders.take('phone-1', 'e')).to.equal(true);
  });
});
