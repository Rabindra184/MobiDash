import { expect } from 'chai';
import {
  networkAnswerText,
  networkErrorText,
  offeredProfiles,
  offersAirplane,
} from '../../web/src/networkControlModel';

describe('dashboard network control (web/src/networkControlModel)', () => {
  it('offers slower networks on an emulator only, and Offline where the device lists it', () => {
    const emulator = ['network.offline', 'network.shaping', 'network.airplane'];
    expect(offeredProfiles(emulator, 'emulator')).to.deep.equal([
      'Normal',
      '4G',
      '3G',
      'Edge',
      'Offline',
    ]);
    // A real phone's shaping needs the session's app, which take control has none of.
    expect(offeredProfiles(emulator, 'real')).to.deep.equal(['Normal', 'Offline']);
    expect(offeredProfiles(['device.locale'], 'real')).to.deep.equal([]);
    expect(offeredProfiles(null, 'real')).to.deep.equal([]);
  });

  it('offers airplane mode where the device lists it', () => {
    expect(offersAirplane(['network.airplane'])).to.equal(true);
    expect(offersAirplane(['network.offline'])).to.equal(false);
    expect(offersAirplane(null)).to.equal(false);
  });

  it('says what the Node read back', () => {
    expect(networkAnswerText({ airplane: true })).to.equal('Airplane mode is on.');
    expect(networkAnswerText({ network: { profile: 'Offline', appTraffic: 'radios' } })).to.match(
      /offline/,
    );
    expect(networkAnswerText({ network: { profile: '3G', appTraffic: 'shaped' } })).to.equal(
      "The device's network is slowed to 3G.",
    );
    expect(
      networkAnswerText({
        network: {
          profile: 'Edge',
          appTraffic: 'none',
          notApplied: { reason: 'console_failed', message: 'the console did not answer' },
        },
      }),
    ).to.equal('Edge (2G) was not applied: the console did not answer');
  });

  it("names the refusals a person can act on, else uses the Hub's sentence", () => {
    expect(networkErrorText('airplane_on', 'x')).to.match(/turn it off first/);
    expect(networkErrorText('lease_not_held', undefined)).to.equal('Control has ended.');
    expect(networkErrorText('no_record', 'x')).to.match(/try again in a moment/);
    // A timeout after the Node may have switched the radios never reads as "nothing changed".
    expect(networkErrorText('timeout', 'timed out', true)).to.match(/may have changed/);
    expect(networkErrorText('unsupported', 'this device cannot be taken offline')).to.equal(
      'this device cannot be taken offline',
    );
  });
});
