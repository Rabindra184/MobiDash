import { expect } from 'chai';
import {
  HEALTH_STALE_MS,
  deviceHealthWarnings,
  nodeStatus,
  sanitizeDevice,
  sanitizeHost,
} from '../../src/node-gateway/health';

const GiB = 1024 ** 3;
const NOW = Date.parse('2026-11-25T12:00:00Z');
const fresh = new Date(NOW - 30_000);
const healthyHost = {
  cpu_count: 10,
  load_1m: 3,
  memory_total_bytes: 16 * GiB,
  memory_available_bytes: 4 * GiB,
  disk_total_bytes: 1000 * GiB,
  disk_free_bytes: 200 * GiB,
};

describe('Node health status (docs/adr/0023)', () => {
  it('is offline without a connection, whatever its last sample said', () => {
    expect(
      nodeStatus({ connected: false, hostHealth: healthyHost, healthReportedAt: fresh, now: NOW }),
    ).to.deep.equal({ status: 'offline', reasons: [] });
  });

  it('is online when connected with a healthy host, or with no sample at all', () => {
    expect(
      nodeStatus({ connected: true, hostHealth: healthyHost, healthReportedAt: fresh, now: NOW })
        .status,
    ).to.equal('online');
    // An older Node, or sampling turned off: no news is not bad news.
    expect(
      nodeStatus({ connected: true, hostHealth: null, healthReportedAt: null, now: NOW }),
    ).to.deep.equal({ status: 'online', reasons: [] });
  });

  it('is degraded with the reason for each host resource that runs short', () => {
    const { status, reasons } = nodeStatus({
      connected: true,
      hostHealth: {
        ...healthyHost,
        disk_free_bytes: 4 * GiB,
        memory_available_bytes: 0.5 * GiB,
        load_1m: 25,
      },
      healthReportedAt: fresh,
      now: NOW,
    });
    expect(status).to.equal('degraded');
    expect(reasons).to.deep.equal(['host_disk_low', 'host_memory_low', 'host_overloaded']);
  });

  it('is degraded when a connected Node stops sampling, not judged on the stale numbers', () => {
    const old = new Date(NOW - HEALTH_STALE_MS - 1);
    expect(
      nodeStatus({
        connected: true,
        hostHealth: { ...healthyHost, disk_free_bytes: 0 },
        healthReportedAt: old,
        now: NOW,
      }),
    ).to.deep.equal({ status: 'degraded', reasons: ['health_stale'] });
  });
});

describe('Device health warnings (docs/adr/0023)', () => {
  const at = '2026-11-25T12:00:00Z';

  it('has none for a healthy phone or one never sampled', () => {
    expect(deviceHealthWarnings(null)).to.deep.equal([]);
    expect(
      deviceHealthWarnings({
        sampledAt: at,
        battery: { level_percent: 80, temperature_c: 30, condition: 'good' },
        storage: { total_bytes: 64 * GiB, free_bytes: 20 * GiB },
        memory: { total_bytes: 6 * GiB, available_bytes: 3 * GiB },
        thermal: 'light',
      }),
    ).to.deep.equal([]);
  });

  it('flags a draining battery but not one that is charging', () => {
    const low = { sampledAt: at, battery: { level_percent: 10, charging: false } };
    expect(deviceHealthWarnings(low)).to.deep.equal(['battery_low']);
    expect(
      deviceHealthWarnings({ ...low, battery: { ...low.battery, charging: true } }),
    ).to.deep.equal([]);
  });

  it('flags heat, a failing battery, low storage and memory, and throttling', () => {
    expect(
      deviceHealthWarnings({
        sampledAt: at,
        battery: { level_percent: 90, temperature_c: 47, condition: 'overheat' },
        storage: { total_bytes: 64 * GiB, free_bytes: 0.5 * GiB },
        memory: { total_bytes: 6 * GiB, available_bytes: 0.1 * GiB },
        thermal: 'severe',
      }),
    ).to.deep.equal([
      'battery_hot',
      'battery_failing',
      'storage_low',
      'memory_low',
      'thermal_throttling',
    ]);
  });

  it('says when nothing could be read', () => {
    expect(deviceHealthWarnings({ sampledAt: at, error: 'timed out' })).to.deep.equal([
      'health_unreadable',
    ]);
  });
});

describe('Health sample sanitizing', () => {
  it('drops impossible values and clamps parts to their whole', () => {
    expect(sanitizeHost({ cpu_count: 0, load_1m: -1, disk_free_bytes: 5.7 } as any)).to.deep.equal({
      disk_free_bytes: 5,
    });
    expect(
      sanitizeDevice(
        {
          udid: 'a',
          battery: { level_percent: 100 },
          storage: { total_bytes: 10, free_bytes: 20 },
          memory: { total_bytes: 10 } as any,
          error: 'x'.repeat(500),
        },
        '2026-11-25T12:00:00Z',
      ),
    ).to.deep.equal({
      sampledAt: '2026-11-25T12:00:00Z',
      battery: { level_percent: 100 },
      storage: { total_bytes: 10, free_bytes: 10 },
      error: 'x'.repeat(200),
    });
  });
});
