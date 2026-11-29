import { expect } from 'chai';
import {
  describeBreaches,
  emptyStats,
  evaluate,
  parseThresholds,
  requestedThresholds,
  type SessionStats,
} from '../../src/session/SessionPerformance';

describe('Performance thresholds (docs/adr/0035)', () => {
  describe('parseThresholds', () => {
    it('reads a number as a max and an object as its stats', () => {
      expect(parseThresholds({ appCpu: 80, appMemMb: { avg: 300, p95: 450 } })).to.deep.equal({
        appCpu: { max: 80 },
        appMemMb: { avg: 300, p95: 450 },
      });
    });

    it('says what is wrong with anything else', () => {
      expect(parseThresholds('80')).to.match(/must be an object/);
      expect(parseThresholds([])).to.match(/must be an object/);
      expect(parseThresholds({})).to.match(/names no limit/);
      expect(parseThresholds({ fps: 30 })).to.match(/fps is not one of appCpu/);
      expect(parseThresholds({ appCpu: { median: 3 } })).to.match(/max, avg, p95/);
      expect(parseThresholds({ appCpu: {} })).to.match(/appCpu names no limit/);
      expect(parseThresholds({ appCpu: 0 })).to.match(/above 0/);
      expect(parseThresholds({ appCpu: Number.NaN })).to.match(/above 0/);
      expect(parseThresholds({ deviceCpu: 101 })).to.match(/at most 100/);
      expect(parseThresholds({ appCpu: '80' })).to.match(/give a number/);
    });

    it('names the capability, or the command, it read', () => {
      expect(parseThresholds({ x: 1 }, 'xenon: assertPerformance')).to.match(
        /^xenon: assertPerformance: x/,
      );
    });
  });

  describe('requestedThresholds', () => {
    it('is null when the session asked for none', () => {
      expect(requestedThresholds({ platformName: 'Android' })).to.equal(null);
    });

    it('takes app limits only from a session that names its app on its platform', () => {
      const limits = { 'xenon:performanceThresholds': { appCpu: 50 } };
      expect(requestedThresholds({ ...limits, platformName: 'Android' })).to.match(
        /need the session's app/,
      );
      expect(
        requestedThresholds({
          ...limits,
          platformName: 'Android',
          'appium:appPackage': 'com.example.app',
        }),
      ).to.deep.equal({ appCpu: { max: 50 } });
      expect(
        requestedThresholds({ ...limits, platformName: 'iOS', 'appium:bundleId': 'com.a.B-1' }),
      ).to.deep.equal({ appCpu: { max: 50 } });
      expect(
        requestedThresholds({ ...limits, platformName: 'iOS', 'appium:bundleId': 'x;y' }),
      ).to.match(/need the session's app/);
      // Device limits need no app.
      expect(
        requestedThresholds({ 'xenon:performanceThresholds': { deviceCpu: 50 } }),
      ).to.deep.equal({ deviceCpu: { max: 50 } });
    });

    it('refuses limits on a session that turned sampling off', () => {
      expect(
        requestedThresholds({
          'xenon:performanceThresholds': { appCpu: 9 },
          'xenon:metrics': false,
        }),
      ).to.match(/xenon:metrics false/);
    });
  });

  describe('evaluate', () => {
    const stats = (over: Partial<SessionStats>): SessionStats => ({ ...emptyStats(), ...over });

    it('passes a value equal to its limit, and breaches one above', () => {
      const s = stats({ appCpu: { n: 4, sum: 100, peak: 50, p95: 48 } });
      expect(evaluate({ appCpu: { max: 50, avg: 25, p95: 48 } }, s)).to.deep.equal({
        verdict: 'passed',
        checks: [
          { metric: 'appCpu', stat: 'max', limit: 50, value: 50, breached: false },
          { metric: 'appCpu', stat: 'avg', limit: 25, value: 25, breached: false },
          { metric: 'appCpu', stat: 'p95', limit: 48, value: 48, breached: false },
        ],
      });
      const over = evaluate({ appCpu: { max: 49.9 } }, s);
      expect(over.verdict).to.equal('breached');
      expect(over.checks[0].breached).to.equal(true);
      // Judged on the exact figure, though shown rounded.
      const near = evaluate(
        { appCpu: { max: 80 } },
        stats({ appCpu: { n: 1, sum: 80.04, peak: 80.04, p95: 80.04 } }),
      );
      expect(near.checks[0]).to.include({ value: 80, breached: true });
    });

    it('is no_data when a limit had no samples and nothing breached', () => {
      const s = stats({ deviceCpu: { n: 2, sum: 20, peak: 15, p95: 14.5 } });
      const judged = evaluate({ deviceCpu: { max: 50 }, appMemMb: { max: 300 } }, s);
      expect(judged.verdict).to.equal('no_data');
      expect(judged.checks[0]).to.deep.equal({
        metric: 'appMemMb',
        stat: 'max',
        limit: 300,
        value: null,
        breached: false,
      });
    });

    it('is breached when any limit is over, even with another without data', () => {
      const s = stats({ deviceCpu: { n: 2, sum: 160, peak: 90, p95: 89 } });
      const judged = evaluate({ deviceCpu: { max: 50 }, appMemMb: { max: 300 } }, s);
      expect(judged.verdict).to.equal('breached');
      expect(describeBreaches(judged.checks)).to.equal('deviceCpu max 90 > 50');
    });

    it('is passed only when every limit had figures within it', () => {
      const s = stats({ appMemMb: { n: 3, sum: 600, peak: 250, p95: 240 } });
      expect(evaluate({ appMemMb: { avg: 300 } }, s).verdict).to.equal('passed');
    });
  });
});
