import { expect } from 'chai';
import {
  AUTOWAIT_DEFAULTS,
  AUTOWAIT_MAX_TIMEOUT_MS,
  AUTOWAIT_MIN_INTERVAL_MS,
  autowaitAnswer,
  enabledCheckedAction,
  enabledTimeoutMessage,
  findLookIntervalMs,
  isLastFindLook,
  mergeAutowait,
  parseAutowait,
} from '../../src/automation/autowait';
import { xenonOwnCategory } from '../../src/failures/failureCategories';

const props = (payload: unknown) => {
  const parsed = parseAutowait(payload);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.props;
};

describe('Autowait settings (catalogue AUT-013)', () => {
  it("is off by default, with the plugin's 10 s timeout and 500 ms interval", () => {
    expect(AUTOWAIT_DEFAULTS).to.deep.equal({
      enabled: false,
      timeoutMs: 10_000,
      intervalMs: 500,
      excludeEnabledCheck: [],
    });
    expect(props(undefined)).to.deep.equal({});
    expect(props(null)).to.deep.equal({});
  });

  it("reads our names, the plugin's and the appium-wait-plugin's", () => {
    expect(
      props({ enabled: true, timeoutMs: 3000, intervalMs: 200, excludeEnabledCheck: ['click'] }),
    ).to.deep.equal({
      enabled: true,
      timeoutMs: 3000,
      intervalMs: 200,
      excludeEnabledCheck: ['click'],
    });
    expect(props({ intervalBetweenAttemptsMs: 250 })).to.deep.equal({ intervalMs: 250 });
    expect(props({ timeout: 4000, intervalBetweenAttempts: 300 })).to.deep.equal({
      timeoutMs: 4000,
      intervalMs: 300,
    });
    // timeoutMs wins over the legacy timeout, as the plugin reads them.
    expect(props({ timeout: 1, timeoutMs: 2000 }).timeoutMs).to.equal(2000);
    expect(props({ enabled: 'true', timeoutMs: '1500' })).to.deep.equal({
      enabled: true,
      timeoutMs: 1500,
    });
  });

  it('bounds every wait: a timeout above 60 s is cut, an interval below 50 ms raised', () => {
    expect(props({ timeoutMs: 3_600_000 }).timeoutMs).to.equal(AUTOWAIT_MAX_TIMEOUT_MS);
    expect(props({ intervalMs: 0 }).intervalMs).to.equal(AUTOWAIT_MIN_INTERVAL_MS);
    expect(props({ timeoutMs: 0 }).timeoutMs).to.equal(0);
  });

  it('refuses a field of the wrong type rather than wait differently from what was asked', () => {
    for (const bad of [
      'on',
      [true],
      { enabled: 'yes' },
      { timeoutMs: -1 },
      { timeoutMs: 'soon' },
      { intervalMs: -5 },
      { excludeEnabledCheck: 'click' },
      { excludeEnabledCheck: [1] },
    ]) {
      expect(parseAutowait(bad), JSON.stringify(bad)).to.have.property('error');
    }
  });

  it('changes only the fields a set names', () => {
    const on = mergeAutowait(AUTOWAIT_DEFAULTS, props({ enabled: true }));
    expect(on).to.deep.equal({ ...AUTOWAIT_DEFAULTS, enabled: true });
    const shorter = mergeAutowait(on, props({ timeoutMs: 2000 }));
    expect(shorter).to.deep.equal({ ...AUTOWAIT_DEFAULTS, enabled: true, timeoutMs: 2000 });
    expect(AUTOWAIT_DEFAULTS.enabled).to.equal(false);
  });

  it("answers in our names and the plugin's interval name", () => {
    expect(autowaitAnswer({ ...AUTOWAIT_DEFAULTS, intervalMs: 250 })).to.deep.equal({
      enabled: false,
      timeoutMs: 10_000,
      intervalMs: 250,
      intervalBetweenAttemptsMs: 250,
      excludeEnabledCheck: [],
    });
  });

  it("names a click, a value and a clear by the plugin's command names, nothing else", () => {
    expect(enabledCheckedAction('POST', '/element/el-1/click')).to.deep.equal({
      elementId: 'el-1',
      command: 'click',
    });
    expect(enabledCheckedAction('POST', '/element/el-1/value')?.command).to.equal('setValue');
    expect(enabledCheckedAction('POST', '/element/el-1/clear')?.command).to.equal('clear');
    expect(enabledCheckedAction('GET', '/element/el-1/click')).to.equal(null);
    expect(enabledCheckedAction('POST', '/element/el-1/text')).to.equal(null);
    expect(enabledCheckedAction('POST', '/element')).to.equal(null);
  });

  it('looks again at least once whenever the timeout is above 0, even when it is no longer than the interval', () => {
    /** The times a find looks, as `findWithAutowait` paces them, if each look took no time. */
    const looks = (timeoutMs: number, intervalMs: number): number[] => {
      const every = findLookIntervalMs({ timeoutMs, intervalMs });
      const at: number[] = [];
      for (let now = 0; ; now += every) {
        at.push(now);
        if (isLastFindLook(now, timeoutMs, every)) return at;
      }
    };
    expect(looks(500, 500)).to.deep.equal([0, 500]);
    expect(looks(300, 500)).to.deep.equal([0, 300]);
    expect(looks(1, 50)).to.deep.equal([0, 1]);
    expect(looks(0, 500)).to.deep.equal([0]);
    expect(looks(200, 50)).to.deep.equal([0, 50, 100, 150, 200]);
    expect(looks(10_000, 500)).to.have.length(21);
    // The interval stored and answered is the one asked for; only the pacing is bounded.
    expect(findLookIntervalMs({ timeoutMs: 300, intervalMs: 500 })).to.equal(300);
    expect(findLookIntervalMs({ timeoutMs: 0, intervalMs: 500 })).to.equal(500);
    // Each look takes time: once the next would come after the deadline, this one is the last.
    expect(isLastFindLook(460, 500, 50)).to.equal(true);
    expect(isLastFindLook(450, 500, 50)).to.equal(false);
  });

  it('times out with the message the failure categories read as a timeout', () => {
    const message = enabledTimeoutMessage(10_000, 'el-1');
    expect(message).to.equal(
      'Autowait timed out after 10000 ms waiting for element el-1 to be enabled',
    );
    expect(xenonOwnCategory(message)).to.equal('TIMEOUT');
  });
});
