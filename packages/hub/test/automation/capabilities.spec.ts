import { expect } from 'chai';
import {
  actionEffectRequested,
  capabilitiesForDevice,
  sessionAppPackage,
} from '../../src/automation/AutomationService';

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

  it('keeps xenon:actionEffect, the Hub own, from Appium at the top level and in appium:options', () => {
    const caps = capabilitiesForDevice(
      {
        platformName: 'iOS',
        'xenon:actionEffect': { enabled: true, settleMs: 500 },
        'appium:options': { 'xenon:actionEffect': true, wdaLaunchTimeout: 60000 },
      },
      iphone,
    );
    expect(caps).to.not.have.property('xenon:actionEffect');
    expect(caps['appium:options']).to.deep.equal({ wdaLaunchTimeout: 60000 });
    expect(caps.platformName).to.equal('iOS');
  });
});

describe('actionEffectRequested', () => {
  it('is off when the session does not ask', () => {
    expect(actionEffectRequested({})).to.deep.equal({ enabled: false, settleMs: 1000 });
    expect(actionEffectRequested({ 'xenon:actionEffect': false })).to.deep.equal({
      enabled: false,
      settleMs: 1000,
    });
  });

  it('is on with the default settle time for true, and with its own for an object', () => {
    expect(actionEffectRequested({ 'xenon:actionEffect': true })).to.deep.equal({
      enabled: true,
      settleMs: 1000,
    });
    expect(
      actionEffectRequested({ 'xenon:actionEffect': { enabled: true, settleMs: 1500 } }),
    ).to.deep.equal({ enabled: true, settleMs: 1500 });
  });

  it('answers an error naming the capability for a value of the wrong type', () => {
    for (const value of ['true', 1, { settleMs: 'x' }, { enabled: 'yes' }, [true]]) {
      const answer = actionEffectRequested({ 'xenon:actionEffect': value });
      expect(answer, JSON.stringify(value))
        .to.have.property('error')
        .that.contains('xenon:actionEffect');
    }
  });
});

describe('actionEffectRequested placement', () => {
  it('reads null as absent', () => {
    expect(actionEffectRequested({ 'xenon:actionEffect': null })).to.deep.equal({
      enabled: false,
      settleMs: 1000,
    });
  });

  it('refuses the capability inside appium:options or options, which would be dropped silently', () => {
    for (const key of ['appium:options', 'options']) {
      const answer = actionEffectRequested({ [key]: { 'xenon:actionEffect': true } });
      expect(answer, key).to.have.property('error').that.contains('top-level');
    }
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
