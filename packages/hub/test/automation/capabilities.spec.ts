import { expect } from 'chai';
import { capabilitiesForDevice } from '../../src/automation/AutomationService';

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
