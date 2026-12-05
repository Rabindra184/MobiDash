import { expect } from 'chai';
import {
  ROUTE_KEYS,
  initialRoute,
  mayWriteRoute,
  parseAppRoute,
  routeHash,
  routeKey,
} from '../../web/src/routing';
import { parseConsentRoute, parseLinkRoute, parseWatchRoute } from '../../web/src/auth';
import { parseSsoRoute } from '../../web/src/ssoModel';

describe('dashboard page routes (web/src/routing)', () => {
  describe('parseAppRoute', () => {
    it('reads every page from its own hash, and the hash routeHash writes reads back', () => {
      for (const key of ROUTE_KEYS) {
        expect(parseAppRoute(`#/${key}`)).to.equal(key);
        expect(parseAppRoute(routeHash(key))).to.equal(key);
      }
    });

    it('takes a trailing slash and a query after the page', () => {
      expect(parseAppRoute('#/devices/')).to.equal('devices');
      expect(parseAppRoute('#/devices?org=acme')).to.equal('devices');
    });

    it('opens a page that was folded into another on the page that took it over', () => {
      expect(parseAppRoute('#/recordings')).to.equal('sessions');
      expect(parseAppRoute('#/settings')).to.equal('account');
    });

    it('names no page for an empty hash, an unknown name or a deeper path', () => {
      for (const hash of [
        '',
        '#',
        '#/',
        '#/nope',
        '#/Devices',
        '#/devices/123',
        'devices',
        '#devices',
      ]) {
        expect(parseAppRoute(hash), hash).to.equal(null);
      }
      expect(parseAppRoute(null)).to.equal(null);
      expect(parseAppRoute(undefined)).to.equal(null);
    });

    it('never names a page from Object.prototype', () => {
      for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
        expect(parseAppRoute(`#/${name}`), name).to.equal(null);
        expect(routeKey(name), name).to.equal(null);
      }
    });

    it('leaves every hash route that is not a page to its own reader', () => {
      const others = [
        '#/wall',
        '#/watch/xst1.abc.def',
        '#/oauth/consent/123e4567-e89b-12d3-a456-426614174000',
        '#/invite/tok_123',
        '#/reset/tok_123',
        '#/sso-denied?reason=no_role',
        '#/sso-test?role=engineer&claims=a,b',
      ];
      for (const hash of others) expect(parseAppRoute(hash), hash).to.equal(null);
      // And the other readers still claim them, so nothing is left unread.
      expect(parseWatchRoute(others[1])).to.equal('xst1.abc.def');
      expect(parseConsentRoute(others[2])).to.not.equal(null);
      expect(parseLinkRoute(others[3])).to.deep.equal({ kind: 'invite', token: 'tok_123' });
      expect(parseSsoRoute(others[5])?.kind).to.equal('denied');
    });
  });

  describe('initialRoute', () => {
    it('opens on the address bar page before the remembered one', () => {
      expect(initialRoute('#/nodes', 'devices')).to.equal('nodes');
    });

    it('falls back to the remembered page, renamed pages included, then Overview', () => {
      expect(initialRoute('', 'devices')).to.equal('devices');
      expect(initialRoute('#/wall', 'apps')).to.equal('apps');
      expect(initialRoute('', 'recordings')).to.equal('sessions');
      expect(initialRoute('#/nope', 'gone')).to.equal('overview');
      expect(initialRoute(undefined, null)).to.equal('overview');
    });
  });

  describe('mayWriteRoute', () => {
    it('writes the page over an empty hash, another page or a hash that names nothing', () => {
      for (const hash of ['', '#', '#/', '#/devices', '#/settings', '#/nope', '#/wallpaper']) {
        expect(mayWriteRoute(hash), hash).to.equal(true);
      }
    });

    it('never writes over a hash route that is not a page', () => {
      const others = [
        '#/wall',
        '#/watch/xst1.a.b',
        '#/oauth/consent/123e4567-e89b-12d3-a456-426614174000',
        '#/invite/t',
        '#/reset/t',
        '#/sso-denied?reason=no_role',
        '#/sso-test?role=x',
      ];
      for (const hash of others) {
        expect(mayWriteRoute(hash), hash).to.equal(false);
      }
    });
  });
});
