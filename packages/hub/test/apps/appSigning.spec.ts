import { expect } from 'chai';
import { inspectApp } from '../../src/apps/appIdentity';
import {
  AppSigningError,
  appIdCovers,
  installRefusal,
  parseXmlPlist,
  signingSummary,
  type AppSigning,
} from '../../src/apps/appSigning';
import {
  apk,
  bufferReader,
  ipa,
  simulatorApp,
  TEST_IPHONE,
  type ProfileSpec,
} from '../support/appFixtures';

const inspect = (buf: Buffer, now?: Date) => inspectApp(bufferReader(buf), buf.length, now);

async function refusal(buf: Buffer): Promise<{ code: string; message: string }> {
  try {
    await inspect(buf);
  } catch (err) {
    expect(err).to.be.instanceOf(AppSigningError);
    return { code: (err as AppSigningError).code, message: (err as Error).message };
  }
  throw new Error('expected a refusal');
}

const iosApp = (profile: ProfileSpec | null) => ipa('com.example.Shop', '2.0', '7', false, profile);
const DAY = 86_400_000;

describe('app signing and provisioning (XEN-112)', () => {
  describe('APK', () => {
    it('records the signature schemes: v1 files and the v2/v3 signing block', async () => {
      expect((await inspect(apk('com.example.a', 1, '1', 'v1'))).signing).to.deep.equal({
        platform: 'android',
        schemes: ['v1'],
      });
      expect((await inspect(apk('com.example.a', 1, '1', 'v2'))).signing).to.deep.equal({
        platform: 'android',
        schemes: ['v2', 'v3'],
      });
    });

    it('refuses an unsigned APK with a reason that says what to do', async () => {
      const r = await refusal(apk('com.example.a', 1, '1', 'none'));
      expect(r.code).to.equal('unsigned');
      expect(r.message).to.match(/not signed.*debug key is fine/);
    });
  });

  describe('IPA', () => {
    it('records a development profile with its devices and expiry', async () => {
      const { signing } = await inspect(iosApp({ devices: [TEST_IPHONE, 'OTHER'] }));
      expect(signing.platform).to.equal('ios');
      const { profile } = signing as Extract<AppSigning, { profile: unknown }>;
      expect(profile).to.include({ kind: 'development', teamId: 'TEAMID1234' });
      expect(profile.devices).to.deep.equal([TEST_IPHONE, 'OTHER']);
      expect(Date.parse(profile.expiresAt)).to.be.greaterThan(Date.now());
    });

    it('tells ad hoc, enterprise and App Store profiles apart, and refuses App Store', async () => {
      const adHoc = await inspect(iosApp({ devices: [TEST_IPHONE], getTaskAllow: false }));
      expect((adHoc.signing as any).profile.kind).to.equal('ad_hoc');
      const enterprise = await inspect(iosApp({ allDevices: true, getTaskAllow: false }));
      expect((enterprise.signing as any).profile).to.include({
        kind: 'enterprise',
        devices: 'all',
      });
      expect((await refusal(iosApp({ getTaskAllow: false }))).code).to.equal('app_store_profile');
    });

    it('refuses an expired profile, a profile for another app, an IPA without a profile and an unsigned app', async () => {
      const expired = await refusal(
        iosApp({ devices: [TEST_IPHONE], expires: new Date(Date.now() - DAY) }),
      );
      expect(expired.code).to.equal('profile_expired');
      expect(expired.message).to.match(/expired on \d{4}-\d\d-\d\d/);
      const other = await refusal(
        iosApp({ devices: [TEST_IPHONE], appId: 'TEAMID1234.com.other.App' }),
      );
      expect(other).to.deep.include({ code: 'profile_mismatch' });
      expect((await refusal(iosApp(null))).code).to.equal('no_profile');
      const unsigned = Buffer.from(
        iosApp({ devices: [] })
          .toString('latin1')
          .replace(/_CodeSignature\/CodeResources/g, '_CodeSignature/CodeResourceX'),
        'latin1',
      );
      expect((await refusal(unsigned)).code).to.equal('unsigned');
    });

    it('records a zipped simulator .app as target simulator instead of refusing it (XEN-188)', async () => {
      const { identity, signing } = await inspect(simulatorApp('com.example.Shop'));
      expect(identity.buildTarget).to.equal('simulator');
      expect(signing).to.deep.equal({ platform: 'ios', target: 'simulator', codeSigned: true });
      // Xcode's "sign to run locally" is not required: a simulator runs unsigned apps.
      const unsigned = Buffer.from(
        simulatorApp('com.example.Shop')
          .toString('latin1')
          .replace(/_CodeSignature\/CodeResources/g, '_CodeSignature/CodeResourceX'),
        'latin1',
      );
      expect((await inspect(unsigned)).signing).to.deep.include({ codeSigned: false });
      // No profile, so nothing to refuse at install: build targets are matched by the library.
      expect(installRefusal(signing, TEST_IPHONE)).to.equal(null);
      expect(signingSummary(signing)).to.equal('simulator');
    });

    it('still refuses an IPA without a profile, pointing at the zipped .app', async () => {
      expect((await refusal(iosApp(null))).message).to.match(/zipped/);
    });

    it('accepts wildcard app ids that cover the bundle id', async () => {
      expect(appIdCovers('TEAM.*', 'com.example.Shop')).to.equal(true);
      expect(appIdCovers('TEAM.com.example.*', 'com.example.Shop')).to.equal(true);
      expect(appIdCovers('TEAM.com.other.*', 'com.example.Shop')).to.equal(false);
      expect(appIdCovers('TEAM.com.example.Shop', 'com.example.Shop')).to.equal(true);
      await inspect(iosApp({ devices: [TEST_IPHONE], appId: 'TEAMID1234.*' }));
    });
  });

  describe('install on a device', () => {
    it('allows a device the profile names, and refuses one it does not or once it expired', async () => {
      const { signing } = await inspect(iosApp({ devices: [TEST_IPHONE] }));
      expect(installRefusal(signing, TEST_IPHONE)).to.equal(null);
      expect(installRefusal(signing, TEST_IPHONE.toLowerCase())).to.equal(null);
      expect(installRefusal(signing, 'SOMEONE-ELSE')).to.deep.include({
        code: 'device_not_provisioned',
      });
      const later = new Date(Date.now() + 365 * DAY);
      expect(installRefusal(signing, TEST_IPHONE, later)).to.deep.include({
        code: 'profile_expired',
      });
    });

    it('lets any device take an enterprise build, and never checks Android or old rows', async () => {
      const { signing } = await inspect(iosApp({ allDevices: true }));
      expect(installRefusal(signing, 'ANY')).to.equal(null);
      const android = (await inspect(apk('com.example.a'))).signing;
      expect(installRefusal(android, 'pixel')).to.equal(null);
      expect(installRefusal(null, 'pixel')).to.equal(null);
    });
  });

  it('parses XML property lists with nesting, dates, booleans and entities', () => {
    const parsed: any = parseXmlPlist(
      '<plist><dict><key>a</key><array><string>x &amp; y</string><integer>3</integer></array>' +
        '<key>b</key><dict><key>c</key><true/></dict><key>d</key><date>2026-01-02T03:04:05Z</date>' +
        '<key>e</key><dict/></dict></plist>',
    );
    expect(parsed.a).to.deep.equal(['x & y', 3]);
    expect(parsed.b).to.deep.equal({ c: true });
    expect(parsed.d.toISOString()).to.equal('2026-01-02T03:04:05.000Z');
    expect(parsed.e).to.deep.equal({});
  });
});
