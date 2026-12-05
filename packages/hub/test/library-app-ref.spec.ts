import { expect } from 'chai';
import { readLibraryAppRef, scrubAppPath, withApp } from '../src/automation/libraryAppRef';

const ID = '3f2b8c1a-9d4e-4f6a-b7c2-1e5a0d9c8b7f';
const OTHER_ID = 'a1b2c3d4-0000-4000-8000-123456789abc';

type Caps = Record<string, unknown>;

/** Every place Appium reads `app` from: both spellings, top level and inside either options. */
const PLACES: [string, (value: unknown) => Caps][] = [
  ['appium:app', (v) => ({ 'appium:app': v })],
  ['app', (v) => ({ app: v })],
  ['appium:options.app', (v) => ({ 'appium:options': { app: v } })],
  ['appium:options.appium:app', (v) => ({ 'appium:options': { 'appium:app': v } })],
  ['options.app', (v) => ({ options: { app: v } })],
  ['options.appium:app', (v) => ({ options: { 'appium:app': v } })],
];

function refusalOf(caps: Caps): string {
  const read = readLibraryAppRef(caps);
  if (!read || !('refusal' in read)) {
    throw new Error(`expected a refusal, got ${JSON.stringify(read)}`);
  }
  return read.refusal;
}

describe('library app reference in capabilities', () => {
  describe('readLibraryAppRef', () => {
    for (const [place, caps] of PLACES) {
      it(`reads a reference from ${place}, lower-casing the id and keeping what was sent`, () => {
        for (const written of [`xenon://${ID}`, `XENON://${ID.toUpperCase()}`, ID]) {
          expect(readLibraryAppRef(caps(written))).to.deep.equal({ appId: ID, written });
        }
      });
    }

    it('leaves a URL, a path, a package id and other values to Appium', () => {
      const values = ['https://x/app.apk', '/tmp/a.apk', 'com.acme.shop', '', undefined, 7];
      for (const [, caps] of PLACES) {
        for (const value of values) {
          expect(readLibraryAppRef(caps(value))).to.equal(null);
        }
      }
    });

    it('finds nothing when no app is named or the options are not objects', () => {
      expect(readLibraryAppRef({})).to.equal(null);
      expect(readLibraryAppRef({ 'appium:options': ID, options: null })).to.equal(null);
    });

    it('leaves two different values to Appium when neither is a reference', () => {
      const caps = { 'appium:app': '/tmp/a.apk', options: { app: 'https://x/app.apk' } };
      expect(readLibraryAppRef(caps)).to.equal(null);
    });

    it('refuses the xenon:// scheme followed by anything but a library app id', () => {
      for (const value of [
        'xenon://not-a-uuid',
        'xenon://',
        'XENON://junk',
        `xenon://${ID}/app.apk`,
      ]) {
        expect(refusalOf({ 'appium:app': value })).to.contain('xenon://');
      }
    });

    it('refuses a reference when another spelling names a different value', () => {
      for (const other of ['/tmp/a.apk', `xenon://${OTHER_ID}`, '']) {
        const caps = { 'appium:app': `xenon://${ID}`, 'appium:options': { app: other } };
        expect(refusalOf(caps)).to.contain('different');
        const reversed = { 'appium:app': other, 'appium:options': { app: `xenon://${ID}` } };
        expect(refusalOf(reversed)).to.contain('different');
      }
    });

    it('accepts the same reference named twice', () => {
      const written = `xenon://${ID}`;
      const caps = { 'appium:app': written, 'appium:options': { app: written } };
      expect(readLibraryAppRef(caps)).to.deep.equal({ appId: ID, written });
    });

    it('does not count an unset spelling as a different value', () => {
      const caps = { 'appium:app': ID, app: undefined, options: { app: null } };
      expect(readLibraryAppRef(caps)).to.deep.equal({ appId: ID, written: ID });
    });

    it('refuses a reference in otherApps, as a string, a JSON array or an array', () => {
      const reference = `xenon://${ID}`;
      const values = [
        reference,
        ID,
        JSON.stringify(['/tmp/a.apk', reference]),
        ['/tmp/a.apk', reference],
      ];
      for (const value of values) {
        expect(refusalOf({ 'appium:otherApps': value })).to.contain('otherApps');
        expect(refusalOf({ otherApps: value })).to.contain('otherApps');
        expect(refusalOf({ 'appium:options': { otherApps: value } })).to.contain('otherApps');
        expect(refusalOf({ options: { 'appium:otherApps': value } })).to.contain('otherApps');
      }
    });

    it('leaves otherApps without a reference to Appium', () => {
      for (const value of ['/tmp/a.apk', '["/tmp/a.apk"]', '[not json', ['https://x/a.apk', 3]]) {
        expect(readLibraryAppRef({ 'appium:otherApps': value })).to.equal(null);
      }
    });
  });

  describe('withApp', () => {
    it('sets every spelling that held the app and leaves the rest and its input untouched', () => {
      const caps = {
        platformName: 'Android',
        app: ID,
        'appium:app': ID,
        'appium:options': { app: ID, 'appium:app': ID, noReset: true },
        options: { app: ID, udid: 'u1' },
      };
      const before = structuredClone(caps);

      expect(withApp(caps, '/t/a.apk')).to.deep.equal({
        platformName: 'Android',
        app: '/t/a.apk',
        'appium:app': '/t/a.apk',
        'appium:options': { app: '/t/a.apk', 'appium:app': '/t/a.apk', noReset: true },
        options: { app: '/t/a.apk', udid: 'u1' },
      });
      expect(caps).to.deep.equal(before);
    });

    it('adds no spelling that did not hold the app', () => {
      const caps = { 'appium:app': ID, app: null, 'appium:options': { noReset: true } };
      expect(withApp(caps, '/t/a.apk')).to.deep.equal({
        'appium:app': '/t/a.apk',
        app: null,
        'appium:options': { noReset: true },
      });
    });
  });

  describe('scrubAppPath', () => {
    it('replaces a path that appears JSON-escaped', () => {
      expect(scrubAppPath('{"app":"/t/a b\\"c.apk"}', '/t/a b"c.apk', 'xenon://1')).to.equal(
        '{"app":"xenon://1"}',
      );
    });

    it('replaces every occurrence, plain or escaped', () => {
      const path = 'C:\\t\\a.apk';
      const text = `no file ${path}, ${JSON.stringify({ app: path })} ${path}`;
      expect(scrubAppPath(text, path, 'xenon://1')).to.equal(
        'no file xenon://1, {"app":"xenon://1"} xenon://1',
      );
    });

    it('returns a text without the path unchanged', () => {
      expect(scrubAppPath('{"app":"/t/b.apk"}', '/t/a.apk', 'xenon://1')).to.equal(
        '{"app":"/t/b.apk"}',
      );
      expect(scrubAppPath('abc', '', 'xenon://1')).to.equal('abc');
    });
  });
});
