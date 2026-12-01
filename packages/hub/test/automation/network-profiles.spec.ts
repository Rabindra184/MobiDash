import { expect } from 'chai';
import {
  afterAirplaneOn,
  delayOnly,
  profileAtStart,
  reshapesAfterAirplane,
  settledAtStart,
  stateOf,
} from '../../src/automation/networkProfiles';
import { viaNote } from '../../src/automation/AutomationService';

describe('network profile answers (docs/adr/0032, docs/adr/0049)', () => {
  it('keeps how app traffic was shaped, console or on-phone VPN', () => {
    expect(stateOf('3G', { profile: '3G', app_traffic: 'shaped', via: 'vpn' })).to.deep.equal({
      profile: '3G',
      appTraffic: 'shaped',
      via: 'vpn',
      commandDelayMs: 100,
    });
    expect(stateOf('4G', { app_traffic: 'shaped', via: 'console' }).via).to.equal('console');
  });

  it('never invents shaping: none stays none, and a stray or unknown via is dropped', () => {
    const refused = stateOf('Edge', {
      app_traffic: 'none',
      via: 'vpn',
      not_applied: { reason: 'vpn_present', message: 'another VPN is up' },
    });
    expect(refused).to.deep.equal({
      profile: 'Edge',
      appTraffic: 'none',
      commandDelayMs: 400,
      notApplied: { reason: 'vpn_present', message: 'another VPN is up' },
    });
    expect(stateOf('3G', { app_traffic: 'shaped', via: 'satellite' })).to.not.have.property('via');
    expect(stateOf('3G', { app_traffic: 'warp' }).appTraffic).to.equal('none');
    expect(stateOf('3G', undefined)).to.deep.equal({
      profile: '3G',
      appTraffic: 'none',
      commandDelayMs: 100,
    });
  });

  it('names the way on the timeline only for shaped traffic', () => {
    expect(viaNote(stateOf('3G', { app_traffic: 'shaped', via: 'vpn' }))).to.equal(
      ' (on-phone VPN)',
    );
    expect(viaNote(stateOf('3G', { app_traffic: 'shaped', via: 'console' }))).to.equal(
      ' (emulator console)',
    );
    expect(viaNote(stateOf('3G', { app_traffic: 'shaped' }))).to.equal('');
    expect(viaNote(delayOnly('3G', 'node', 'no'))).to.equal('');
  });

  it('stops calling app traffic shaped only when the Node says airplane mode took its VPN', () => {
    const vpn = stateOf('3G', { app_traffic: 'shaped', via: 'vpn' });
    const off = afterAirplaneOn(vpn, { airplane: true, shaping_stopped: true });
    expect(off).to.include({ profile: '3G', appTraffic: 'none', commandDelayMs: 100 });
    expect(off).to.not.have.property('via');
    expect(off.notApplied?.reason).to.equal('airplane_on');
    expect(off.notApplied?.message).to.contain('airplane mode is on');
    // The Node did not say so: no guess.
    expect(afterAirplaneOn(vpn, { airplane: true })).to.equal(vpn);
    // An emulator's console throttling is not the VPN.
    const console = stateOf('3G', { app_traffic: 'shaped', via: 'console' });
    expect(afterAirplaneOn(console, { airplane: true, shaping_stopped: true })).to.equal(console);
  });

  it('asks for a shaping profile again after airplane mode, never Normal or Offline', () => {
    expect(reshapesAfterAirplane(delayOnly('Edge', 'airplane_on', 'x'))).to.equal(true);
    expect(reshapesAfterAirplane(delayOnly('Normal', 'x', 'x'))).to.equal(false);
    expect(reshapesAfterAirplane(stateOf('Offline', { app_traffic: 'radios' }))).to.equal(false);
  });

  it('sends the profile with the start only where the Node shapes before Appium', () => {
    const app = { 'appium:appPackage': 'com.example.app' };
    expect(profileAtStart('3G', app, 'Android', true)).to.equal('3G');
    expect(profileAtStart('Offline', app, 'android', true)).to.equal('Offline');
    // An older Node, iOS, Normal, no profile: device.network after the start, as before.
    expect(profileAtStart('3G', app, 'Android', false)).to.equal(null);
    expect(profileAtStart('3G', app, 'iOS', true)).to.equal(null);
    expect(profileAtStart('Normal', app, 'Android', true)).to.equal(null);
    expect(profileAtStart(null, app, 'Android', true)).to.equal(null);
    // Appium installs the app during the create: its uid may not be the one the VPN was built for.
    expect(profileAtStart('3G', { 'appium:app': '/a.apk' }, 'Android', true)).to.equal(null);
    expect(profileAtStart('3G', { 'appium:fullReset': true }, 'Android', true)).to.equal(null);
    expect(profileAtStart('3G', { 'appium:fullReset': 'true' }, 'Android', true)).to.equal(null);
    // Every spelling: unprefixed, nested in appium:options, other apps.
    expect(profileAtStart('3G', { app: '/a.apk' }, 'Android', true)).to.equal(null);
    expect(profileAtStart('3G', { 'appium:options': { app: '/a.apk' } }, 'Android', true)).to.equal(
      null,
    );
    expect(
      profileAtStart('3G', { 'appium:options': { fullReset: true } }, 'Android', true),
    ).to.equal(null);
    expect(profileAtStart('3G', { 'appium:otherApps': ['/b.apk'] }, 'Android', true)).to.equal(
      null,
    );
    expect(profileAtStart('3G', { 'appium:fullReset': false, ...app }, 'Android', true)).to.equal(
      '3G',
    );
  });

  it("takes the start's answer as settled unless the app was not installed yet", () => {
    expect(settledAtStart(undefined)).to.equal(false);
    expect(settledAtStart({})).to.equal(true);
    expect(settledAtStart({ not_applied: { reason: 'vpn_present' } })).to.equal(true);
    expect(settledAtStart({ not_applied: { reason: 'app_not_installed' } })).to.equal(false);
  });
});
