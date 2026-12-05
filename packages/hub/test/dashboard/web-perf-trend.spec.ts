import { expect } from 'chai';
import {
  chooseTrendApp,
  defaultTrendApp,
  isHomeScreen,
  trendAppKey,
} from '../../web/src/perfTrendModel';

describe('performance trend: the app shown first (web/src/perfTrendModel)', () => {
  it('knows the home screens an idle phone shows', () => {
    for (const id of [
      'com.sec.android.app.launcher',
      'com.android.launcher3',
      'com.google.android.apps.nexuslauncher',
      'com.bbk.launcher2',
      'com.android.systemui',
      'com.miui.home',
      'com.apple.springboard',
    ]) {
      expect(isHomeScreen(id), id).to.equal(true);
    }
  });

  it('never takes a team\'s own app for a home screen, "launcher" in its name or not', () => {
    for (const id of [
      'com.example.shop',
      'com.android.chrome',
      'dev.xenon.agent',
      'com.acme.launcher',
      'com.example.gamelauncher',
    ]) {
      expect(isHomeScreen(id), id).to.equal(false);
    }
  });

  it('shows the commonest app that is not a home screen, else the first', () => {
    const launcher = { appId: 'com.sec.android.app.launcher', sessions: 40 };
    const shop = { appId: 'com.example.shop', sessions: 12 };
    expect(defaultTrendApp([launcher, shop])).to.equal(shop);
    expect(defaultTrendApp([launcher])).to.equal(launcher);
    expect(defaultTrendApp([])).to.equal(undefined);
  });

  describe('chooseTrendApp, when figures arrive', () => {
    const launcher = { appId: 'com.sec.android.app.launcher', platform: 'android' };
    const shop = { appId: 'com.example.shop', platform: 'android' };
    const demo = { appId: 'lab.acceptance.mydemo', platform: 'ios' };
    const apps = [launcher, shop, demo];

    it('keeps the app already chosen while the filter still has figures for it', () => {
      expect(chooseTrendApp(trendAppKey(launcher), trendAppKey(demo), apps)).to.equal(
        trendAppKey(launcher),
      );
    });

    it("otherwise shows the build's own app", () => {
      expect(
        chooseTrendApp(trendAppKey({ appId: 'gone', platform: null }), trendAppKey(demo), apps),
      ).to.equal(trendAppKey(demo));
    });

    it('otherwise the commonest app that is not a home screen, and none without figures', () => {
      expect(chooseTrendApp('', '', apps)).to.equal(trendAppKey(shop));
      expect(chooseTrendApp('', '', [])).to.equal('');
    });
  });
});
