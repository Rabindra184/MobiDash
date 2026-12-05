import { expect } from 'chai';
import { defaultTrendApp, isHomeScreen } from '../../web/src/perfTrendModel';

describe('performance trend: the app shown first (web/src/perfTrendModel)', () => {
  it('knows the home screens an idle phone shows', () => {
    for (const id of [
      'com.sec.android.app.launcher',
      'com.android.launcher3',
      'com.google.android.apps.nexuslauncher',
      'com.android.systemui',
      'com.miui.home',
      'com.apple.springboard',
    ]) {
      expect(isHomeScreen(id), id).to.equal(true);
    }
    for (const id of ['com.example.shop', 'com.android.chrome', 'dev.xenon.agent']) {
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
});
