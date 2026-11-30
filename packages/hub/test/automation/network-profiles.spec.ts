import { expect } from 'chai';
import { stateOf, delayOnly } from '../../src/automation/networkProfiles';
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
});
