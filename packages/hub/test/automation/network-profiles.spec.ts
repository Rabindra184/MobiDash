import { expect } from 'chai';
import {
  afterAirplaneOn,
  delayOnly,
  lossNote,
  lossNotApplied,
  lossPpmOf,
  profileAtStart,
  requestedLoss,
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

describe('packet loss (docs/adr/0049)', () => {
  it('takes a percent from 0 to 50, a number or a string of one, as parts per million', () => {
    expect(lossPpmOf(undefined, 'x')).to.equal(0);
    expect(lossPpmOf(null, 'x')).to.equal(0);
    expect(lossPpmOf(0, 'x')).to.equal(0);
    expect(lossPpmOf(2, 'x')).to.equal(20_000);
    expect(lossPpmOf(0.25, 'x')).to.equal(2_500);
    expect(lossPpmOf('1.5', 'x')).to.equal(15_000);
    expect(lossPpmOf(50, 'x')).to.equal(500_000);
    // Asked for, never taken as none.
    expect(lossPpmOf(0.00001, 'x')).to.equal(1);
    for (const bad of [50.01, -1, NaN, Infinity, 'two', '-1', '1e1', true, {}, []]) {
      expect(lossPpmOf(bad, 'x'), String(bad)).to.have.property('refusal');
    }
  });

  it('rides only on a profile that shapes', () => {
    expect(requestedLoss({}, null)).to.equal(0);
    expect(requestedLoss({ 'xenon:packetLoss': 0 }, 'Normal')).to.equal(0);
    expect(requestedLoss({ 'xenon:packetLoss': 3 }, 'Edge')).to.equal(30_000);
    for (const profile of [null, 'Normal', 'Offline'] as const) {
      expect(requestedLoss({ 'xenon:packetLoss': 3 }, profile)).to.have.property('refusal');
    }
  });

  it('reports what the Node read back, never what was asked', () => {
    const shaped = { profile: '3G', app_traffic: 'shaped', via: 'vpn' };
    expect(stateOf('3G', { ...shaped, loss_ppm: 20_000 }, 20_000).packetLoss).to.deep.equal({
      percent: 2,
      protocol: 'udp',
    });
    // Running loss on traffic that is not shaped is not believed.
    expect(stateOf('3G', { app_traffic: 'none', loss_ppm: 20_000 }).packetLoss).to.equal(undefined);
    // Asked and not running: the Node's reason, else the profile's, else not confirmed.
    const console = stateOf(
      '3G',
      { ...shaped, via: 'console', loss_not_applied: { reason: 'console', message: 'm' } },
      20_000,
    );
    expect(console.packetLossNotApplied).to.deep.equal({ reason: 'console', message: 'm' });
    const refused = stateOf(
      '3G',
      { app_traffic: 'none', not_applied: { reason: 'proxied', message: 'p' } },
      20_000,
    );
    expect(refused.packetLossNotApplied!.reason).to.equal('proxied');
    expect(stateOf('3G', shaped, 20_000).packetLossNotApplied!.reason).to.equal('not_confirmed');
    // Other loss than asked is reported as it runs, and as not what was asked.
    const other = stateOf('3G', { ...shaped, loss_ppm: 10_000 }, 20_000);
    expect(other.packetLoss!.percent).to.equal(1);
    expect(other.packetLossNotApplied!.reason).to.equal('not_confirmed');
    expect(stateOf('3G', shaped)).to.not.have.property('packetLossNotApplied');
  });

  it('says on the timeline what runs, or why not', () => {
    const shaped = stateOf('3G', { app_traffic: 'shaped', via: 'vpn', loss_ppm: 5_000 }, 5_000);
    expect(lossNote(shaped)).to.equal(', UDP loss 0.5%');
    const not = lossNotApplied(shaped, 5_000, 'node', 'old Node');
    expect(not).to.not.have.property('packetLoss');
    expect(lossNote(not)).to.equal(', packet loss not applied (node)');
    expect(lossNotApplied(shaped, 0, 'node', 'x')).to.equal(shaped);
    expect(lossNote(stateOf('3G', { app_traffic: 'shaped' }))).to.equal('');
  });
});
