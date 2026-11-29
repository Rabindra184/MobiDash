import { expect } from 'chai';
import { metricsFor } from '../../src/session/SessionMetricsService';

describe('metricsFor (docs/adr/0035)', () => {
  it('names the Android app by its package, only when it is one', () => {
    expect(metricsFor({ 'appium:appPackage': 'com.example.app' }, 'android')).to.deep.equal({
      app_package: 'com.example.app',
    });
    expect(metricsFor({ 'appium:appPackage': 'x; reboot' }, 'android')).to.deep.equal({});
  });

  it('names the iOS app by its bundle id, only when it is one', () => {
    expect(metricsFor({ 'appium:bundleId': 'com.example.App-1' }, 'iOS')).to.deep.equal({
      app_bundle_id: 'com.example.App-1',
    });
    expect(metricsFor({ 'appium:bundleId': 'com.x;reboot' }, 'ios')).to.deep.equal({});
    // An Android package capability means nothing on an iPhone.
    expect(metricsFor({ 'appium:appPackage': 'com.example.app' }, 'ios')).to.deep.equal({});
  });

  it('is off with xenon:metrics false', () => {
    expect(metricsFor({ 'xenon:metrics': false, 'appium:bundleId': 'com.a.b' }, 'ios')).to.equal(
      null,
    );
  });
});
