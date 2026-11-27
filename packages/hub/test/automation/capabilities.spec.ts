import { expect } from 'chai';
import { capabilitiesForDevice, sessionAppPackage } from '../../src/automation/AutomationService';

const iphone = { id: 'd', udid: 'u1', nodeId: 'n', platform: 'ios', sdk: '27' };

describe('capabilitiesForDevice', () => {
  it('drops a client webDriverAgentUrl in every spelling, at the top level and in appium:options', () => {
    const caps = capabilitiesForDevice(
      {
        'appium:webDriverAgentUrl': 'http://127.0.0.1:51000',
        webDriverAgentUrl: 'http://127.0.0.1:51002',
        'appium:options': {
          webDriverAgentUrl: 'http://127.0.0.1:51004',
          'appium:webDriverAgentUrl': 'http://127.0.0.1:51006',
          wdaLaunchTimeout: 60000,
        },
      },
      iphone,
    );
    expect(caps).to.not.have.any.keys('appium:webDriverAgentUrl', 'webDriverAgentUrl');
    expect(caps['appium:options']).to.deep.equal({ wdaLaunchTimeout: 60000 });
  });

  it('keeps the session on the leased device even when appium:options names another', () => {
    const caps = capabilitiesForDevice(
      { 'appium:udid': 'other', 'appium:options': { udid: 'other', 'appium:udid': 'other' } },
      { ...iphone, platform: 'android' },
    );
    expect(caps['appium:udid']).to.equal('u1');
    expect(caps['appium:options']).to.deep.equal({});
    expect(caps['appium:automationName']).to.equal('UiAutomator2');
  });

  it('leaves an appium:options that is not an object for Appium to refuse', () => {
    const caps = capabilitiesForDevice({ 'appium:options': 'x' }, iphone);
    expect(caps['appium:options']).to.equal('x');
  });
});

describe('sessionAppPackage', () => {
  it("names the Android package or iOS bundle id the Node stops at the session's end, and nothing a shell could misread", () => {
    expect(sessionAppPackage({ 'appium:appPackage': 'com.android.settings' }, 'android')).to.equal(
      'com.android.settings',
    );
    expect(sessionAppPackage({ 'appium:bundleId': 'com.example.Food-Truck1' }, 'IOS')).to.equal(
      'com.example.Food-Truck1',
    );
    // Each platform reads only its own capability.
    expect(sessionAppPackage({ 'appium:appPackage': 'com.android.settings' }, 'ios')).to.equal(
      undefined,
    );
    expect(sessionAppPackage({ 'appium:bundleId': 'com.example.app' }, 'android')).to.equal(
      undefined,
    );
    for (const bad of ['com.x;reboot', '.com.x', 'com..x', '', 'a'.repeat(256)]) {
      expect(sessionAppPackage({ 'appium:bundleId': bad }, 'ios')).to.equal(undefined);
    }
    // No bundle id on iOS: the Node stops the app in front instead.
    expect(sessionAppPackage({ 'appium:app': '/tmp/Food Truck.ipa' }, 'ios')).to.equal(undefined);
  });
});
