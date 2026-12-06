import { expect } from 'chai';
import { metricsFor, sessionAppPackage } from '../src/session/SessionMetricsService';
import { requestedThresholds } from '../src/session/SessionPerformance';
import { LIBRARY_APP_CAPABILITY, libraryAppOf, sessionApp } from '../src/session/sessionApp';

const library = (packageId: string) => ({ [LIBRARY_APP_CAPABILITY]: { id: 'x', packageId } });

/** Every place Appium reads `name` from. */
const spellings = (name: string, value: string): Array<Record<string, unknown>> => [
  { [`appium:${name}`]: value },
  { [name]: value },
  { 'appium:options': { [name]: value } },
  { 'appium:options': { [`appium:${name}`]: value } },
  { options: { [name]: value } },
  { options: { [`appium:${name}`]: value } },
];

describe("a session's app (docs/adr/0035, docs/adr/0058)", () => {
  it('reads the Android package in every spelling Appium takes', () => {
    for (const caps of spellings('appPackage', 'com.example.app')) {
      expect(sessionApp(caps, 'Android'), JSON.stringify(caps)).to.equal('com.example.app');
      // A package means nothing on an iPhone.
      expect(sessionApp(caps, 'ios'), JSON.stringify(caps)).to.equal(undefined);
    }
  });

  it('reads the iOS bundle id in every spelling Appium takes', () => {
    for (const caps of spellings('bundleId', 'com.example.App-1')) {
      expect(sessionApp(caps, 'iOS'), JSON.stringify(caps)).to.equal('com.example.App-1');
      expect(sessionApp(caps, 'android'), JSON.stringify(caps)).to.equal(undefined);
    }
  });

  it("is the library app's when the test names none", () => {
    expect(sessionApp(library('com.acme.shop'), 'android')).to.equal('com.acme.shop');
    expect(sessionApp(library('com.acme.Shop-1'), 'ios')).to.equal('com.acme.Shop-1');
    expect(sessionAppPackage(library('com.acme.shop'), 'android')).to.equal('com.acme.shop');
  });

  it("is the test's own over the library app's, wherever the test names it", () => {
    for (const caps of spellings('appPackage', 'com.other')) {
      expect(
        sessionApp({ ...library('com.acme.shop'), ...caps }, 'android'),
        JSON.stringify(caps),
      ).to.equal('com.other');
    }
  });

  it('takes what Appium would when spellings differ: appium:options over the top level', () => {
    expect(
      sessionApp(
        { 'appium:appPackage': 'com.top', 'appium:options': { appPackage: 'com.inside' } },
        'android',
      ),
    ).to.equal('com.inside');
  });

  it('does not fall back to the library app when the test names its own badly', () => {
    expect(
      sessionApp({ ...library('com.acme.shop'), 'appium:appPackage': 'x; reboot' }, 'android'),
    ).to.equal(undefined);
  });

  it("checks the library app's id as it does the test's, since it reaches a shell", () => {
    for (const platform of ['android', 'ios']) {
      expect(sessionApp(library('a; rm -rf /'), platform)).to.equal(undefined);
      expect(sessionApp(library(`com.${'a'.repeat(256)}`), platform)).to.equal(undefined);
    }
  });

  it('reads the Hub-owned capability only when it is well formed', () => {
    const binding = { id: 'x', packageId: 'com.acme.shop', devices: ['d1'] };
    expect(libraryAppOf({ [LIBRARY_APP_CAPABILITY]: binding })).to.deep.equal(binding);
    for (const bad of [
      undefined,
      null,
      'com.acme.shop',
      [],
      { packageId: 'com.acme.shop' },
      { id: 'x' },
      { id: '', packageId: 'com.acme.shop' },
      { id: 'x', packageId: 7 },
      { id: 'x', packageId: 'com.acme.shop', devices: 'd1' },
      { id: 'x', packageId: 'com.acme.shop', devices: [1] },
    ]) {
      expect(libraryAppOf({ [LIBRARY_APP_CAPABILITY]: bad }), JSON.stringify(bad)).to.equal(null);
    }
  });

  it('names the library app to the Node for CPU and memory', () => {
    expect(metricsFor(library('com.acme.shop'), 'android')).to.deep.equal({
      app_package: 'com.acme.shop',
    });
    expect(metricsFor(library('com.acme.shop'), 'ios')).to.deep.equal({
      app_bundle_id: 'com.acme.shop',
    });
  });

  it('allows app limits on a session whose only app is the library one', () => {
    const limits = { 'xenon:performanceThresholds': { appCpu: 50 }, ...library('com.acme.shop') };
    for (const platformName of ['Android', 'iOS', undefined]) {
      expect(requestedThresholds({ ...limits, platformName })).to.deep.equal({
        appCpu: { max: 50 },
      });
    }
  });
});
