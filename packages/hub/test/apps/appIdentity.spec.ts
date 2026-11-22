import { expect } from 'chai';
import {
  AppIdentityError,
  manifestIdentity,
  readAppIdentity,
  validPackageId,
} from '../../src/apps/appIdentity';
import { apk, binaryManifest, bufferReader, ipa, xmlPlist, zip } from '../support/appFixtures';

async function identify(buf: Buffer) {
  return readAppIdentity(bufferReader(buf), buf.length);
}

async function refusal(buf: Buffer): Promise<string> {
  try {
    await identify(buf);
  } catch (err) {
    expect(err).to.be.instanceOf(AppIdentityError);
    return (err as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('app identity from the stored file', () => {
  it('reads package, versionName and versionCode from an APK manifest', async () => {
    expect(await identify(apk('com.example.shop', 42, '1.2.3'))).to.deep.equal({
      platform: 'android',
      packageId: 'com.example.shop',
      version: '1.2.3',
      buildNumber: '42',
    });
  });

  it('names attributes by resource id when an obfuscator blanked their names', () => {
    const manifest = binaryManifest({
      package: 'com.example.shop',
      versionCode: 7,
      versionName: '7.0',
      obfuscated: true,
    });
    expect(manifestIdentity(manifest)).to.include({ version: '7.0', buildNumber: '7' });
  });

  it("reads an IPA's own Info.plist, XML or binary, never a plug-in's", async () => {
    for (const binary of [false, true]) {
      expect(await identify(ipa('com.example.Shop-Beta', '2.0', '7', binary))).to.deep.equal({
        platform: 'ios',
        packageId: 'com.example.Shop-Beta',
        version: '2.0',
        buildNumber: '7',
      });
    }
  });

  it('reads stored (uncompressed) entries too', async () => {
    const stored = zip([
      { name: 'AndroidManifest.xml', data: binaryManifest({ package: 'a.b' }), stored: true },
    ]);
    expect((await identify(stored)).packageId).to.equal('a.b');
  });

  it('refuses what is not an app, whatever the file was called', async () => {
    expect(await refusal(Buffer.from('not a zip at all'))).to.match(/not a zip/);
    expect(await refusal(zip([{ name: 'readme.txt', data: Buffer.from('hi') }]))).to.match(
      /neither an APK nor an IPA/,
    );
    const two = zip([
      { name: 'Payload/A.app/Info.plist', data: xmlPlist({ CFBundleIdentifier: 'a.a' }) },
      { name: 'Payload/B.app/Info.plist', data: xmlPlist({ CFBundleIdentifier: 'b.b' }) },
    ]);
    expect(await refusal(two)).to.match(/more than one app/);
  });

  it('refuses an id that could reach a shell', async () => {
    const evil = zip([
      {
        name: 'AndroidManifest.xml',
        data: binaryManifest({ package: 'com.example.shop;reboot' }),
      },
    ]);
    expect(await refusal(evil)).to.match(/no valid package/);
    const evilIos = zip([
      {
        name: 'Payload/X.app/Info.plist',
        data: xmlPlist({ CFBundleIdentifier: 'com.example.$(id)' }),
      },
    ]);
    expect(await refusal(evilIos)).to.match(/no valid bundle/);
  });

  it('refuses a truncated or garbled manifest without throwing anything else', async () => {
    const manifest = binaryManifest({ package: 'com.example.shop', versionCode: 1 });
    const cut = zip([{ name: 'AndroidManifest.xml', data: manifest.subarray(0, 60) }]);
    expect(await refusal(cut)).to.match(/AndroidManifest/);
    const garbled = Buffer.from(manifest);
    garbled.fill(0xff, 12, 40);
    expect(
      await refusal(zip([{ name: 'AndroidManifest.xml', data: garbled }])),
    ).to.match(/AndroidManifest/);
  });

  it('reads only the index and one entry, not the whole file', async () => {
    const big = zip([
      { name: 'assets/blob.bin', data: Buffer.alloc(2 * 1024 * 1024, 7), stored: true },
      { name: 'AndroidManifest.xml', data: binaryManifest({ package: 'com.example.big' }) },
    ]);
    let read = 0;
    const reader = async (offset: number, length: number) => {
      read += length;
      return big.subarray(offset, offset + length);
    };
    await readAppIdentity(reader, big.length);
    expect(read).to.be.below(80 * 1024);
  });

  it('accepts only package names and bundle ids', () => {
    expect(validPackageId('android', 'com.example.shop_2')).to.equal(true);
    expect(validPackageId('android', 'shop')).to.equal(false);
    expect(validPackageId('android', 'com.example shop')).to.equal(false);
    expect(validPackageId('ios', 'com.example.Shop-Beta')).to.equal(true);
    expect(validPackageId('ios', '-rf')).to.equal(false);
    expect(validPackageId('ios', 'com..x')).to.equal(false);
    expect(validPackageId('ios', 'a/b')).to.equal(false);
  });
});
