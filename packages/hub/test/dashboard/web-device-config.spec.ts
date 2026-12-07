import { expect } from 'chai';
import {
  availableSettings,
  buildDeviceConfig,
  canRotate,
  configErrorText,
  emptySettingsForm,
  rotateTarget,
  rotationNote,
} from '../../web/src/deviceConfigModel';

const ALL = availableSettings([
  'device.locale',
  'device.time_zone',
  'device.appearance',
  'device.font_scale',
  'device.display_density',
  'device.time',
  'device.location',
]);

describe('dashboard: device settings during a session', () => {
  it('offers only the settings the device lists, and none for a device that lists nothing', () => {
    expect(availableSettings(['device.locale', 'device.location', 'stream.open'])).to.deep.equal([
      'locale',
      'location',
    ]);
    expect(availableSettings(null)).to.deep.equal([]);
    expect(availableSettings([])).to.deep.equal([]);
  });

  it('sends only what was filled in and the device can take', () => {
    expect(
      buildDeviceConfig({ ...emptySettingsForm(), locale: 'de-DE' }, ['locale']),
    ).to.deep.equal({ body: { locale: 'de-DE' } });
    const notOffered = buildDeviceConfig({ ...emptySettingsForm(), locale: 'de-DE' }, ['location']);
    expect(notOffered).to.deep.equal({ error: 'Choose at least one setting to change.' });
    expect(buildDeviceConfig(emptySettingsForm(), ALL)).to.deep.equal({
      error: 'Choose at least one setting to change.',
    });
  });

  it('refuses values the Hub would refuse, naming what is allowed', () => {
    const err = (patch: object) => {
      const out = buildDeviceConfig({ ...emptySettingsForm(), ...patch }, ALL);
      return 'error' in out ? out.error : '';
    };
    expect(err({ locale: 'german' })).to.contain('de-DE');
    expect(err({ timeZone: '../etc' })).to.contain('Europe/Berlin');
    expect(err({ fontScale: '4' })).to.contain('0.5 to 3');
    expect(err({ displayDensity: '50' })).to.contain('72 to 1000');
    expect(err({ latitude: '91', longitude: '0' })).to.contain('-90 to 90');
    expect(err({ latitude: '10', longitude: '' })).to.contain('both');
  });

  it('builds a location, clears one, and sends the device time in UTC', () => {
    const at = buildDeviceConfig(
      { ...emptySettingsForm(), latitude: '52.5', longitude: '13.4' },
      ALL,
    );
    expect(at).to.deep.equal({ body: { location: { latitude: 52.5, longitude: 13.4 } } });
    expect(buildDeviceConfig({ ...emptySettingsForm(), clearLocation: true }, ALL)).to.deep.equal({
      body: { location: null },
    });
    const time = buildDeviceConfig({ ...emptySettingsForm(), time: '2026-12-05T10:00' }, ALL);
    expect('body' in time && typeof time.body.time === 'string').to.equal(true);
    expect((time as { body: { time: string } }).body.time).to.match(/Z$/);
    const both = buildDeviceConfig(
      { ...emptySettingsForm(), appearance: 'dark', fontScale: '1.3', displayDensity: '480' },
      ALL,
    );
    expect(both).to.deep.equal({
      body: { appearance: 'dark', fontScale: 1.3, displayDensity: 480 },
    });
  });

  it('words the Hub refusals a person can act on', () => {
    expect(configErrorText('unsupported', ['device.locale'])).to.contain('language');
    expect(configErrorText('lease_not_held')).to.contain('control');
    expect(configErrorText('device_busy')).to.contain('busy');
    expect(configErrorText('something_new')).to.contain('something_new');
  });

  it('offers Rotate only while holding control of a device that can turn', () => {
    expect(canRotate(['device.orientation'], true)).to.equal(true);
    expect(canRotate(['device.locale'], true)).to.equal(false);
    expect(canRotate(null, true)).to.equal(false);
    expect(canRotate(['device.orientation'], false)).to.equal(false);
  });

  it('turns to the other orientation of the picture on screen', () => {
    expect(rotateTarget(1080, 2220)).to.equal('landscape');
    expect(rotateTarget(2220, 1080)).to.equal('portrait');
  });

  it('says when the app stays as it was, and nothing otherwise', () => {
    const o = (current: string) => ({ orientation: { requested: 'landscape', current } });
    expect(rotationNote(o('portrait'))).to.equal('The app on screen stays in portrait');
    expect(rotationNote(o('landscape'))).to.equal(null);
    expect(rotationNote(o('unknown'))).to.equal(null);
    expect(rotationNote({})).to.equal(null);
  });

  it('words the rotation refusals', () => {
    expect(configErrorText('no_runner')).to.equal(
      "The iPhone's input isn't running. Open its screen again, or try in a moment.",
    );
    expect(configErrorText('appium_session')).to.equal(
      'A test is driving this device; rotate it from the test.',
    );
  });

  it('keeps orientation out of the settings panel', () => {
    expect(availableSettings(['device.orientation'])).to.deep.equal([]);
  });
});
