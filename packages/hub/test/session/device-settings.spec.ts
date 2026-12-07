/**
 * The body of `POST /xenon/api/v1/sessions/:id/device-config` as the Hub checks it before a Node
 * sees it (ADR-0024). The screen-lock PIN (CFG-015, ADR-0055) is never quoted back.
 */
import { expect } from 'chai';
import { DeviceConfigError, parseDeviceSettings } from '../../src/session/DeviceConfigService';

function refusal(body: unknown): DeviceConfigError {
  try {
    parseDeviceSettings(body);
  } catch (err) {
    if (err instanceof DeviceConfigError) return err;
    throw err;
  }
  throw new Error(`expected ${JSON.stringify(body)} to be refused`);
}

describe('device settings: screen lock', () => {
  it("sends a PIN of 4 to 16 digits, or null to remove it, in the Node's name", () => {
    expect(parseDeviceSettings({ screenLock: { pin: '2580' } })).to.deep.equal({
      settings: ['screenLock'],
      params: { screen_lock: { pin: '2580' } },
    });
    expect(parseDeviceSettings({ screenLock: { pin: '1234567890123456' } }).params).to.deep.equal({
      screen_lock: { pin: '1234567890123456' },
    });
    expect(parseDeviceSettings({ screenLock: null }).params).to.deep.equal({ screen_lock: null });
  });

  it('refuses anything else without quoting it, and passes nothing extra on', () => {
    for (const screenLock of [
      { pin: '123' },
      { pin: '12345678901234567' },
      { pin: '12a45' },
      { pin: '1234; reboot' },
      { pin: 1234 },
      {},
      '2580',
      true,
    ]) {
      const error = refusal({ screenLock });
      expect([error.status, error.code]).to.deep.equal([400, 'invalid_request']);
      expect(error.message).to.not.include('reboot').and.not.include('12a45');
    }
    const { params } = parseDeviceSettings({ screenLock: { pin: '2580', password: 'x' } });
    expect(params).to.deep.equal({ screen_lock: { pin: '2580' } });
  });
});

describe('device settings: orientation', () => {
  it('sends portrait or landscape as orientation', () => {
    expect(parseDeviceSettings({ orientation: 'landscape' })).to.deep.equal({
      settings: ['orientation'],
      params: { orientation: 'landscape' },
    });
    expect(parseDeviceSettings({ orientation: 'portrait' }).params).to.deep.equal({
      orientation: 'portrait',
    });
  });

  it('refuses any other orientation', () => {
    for (const orientation of ['sideways', 90, null]) {
      const error = refusal({ orientation });
      expect([error.status, error.code]).to.deep.equal([400, 'invalid_request']);
      expect(error.message).to.equal('orientation must be portrait or landscape');
    }
  });
});
