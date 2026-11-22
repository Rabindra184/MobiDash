import { expect } from 'chai';
import {
  authHeaders,
  classifyFailure,
  errorMessage,
  mediaQuery,
  modeFromMe,
  needsStreamToken,
  parseLinkRoute,
  parseWatchRoute,
  withMediaQuery,
  type AuthState,
} from '../../web/src/auth';

const cookie: AuthState = { mode: 'cookie', apiKey: null, csrfToken: 'csrf-123' };
const key: AuthState = { mode: 'key', apiKey: 'xk_abcdefgh_secret', csrfToken: null };
const open: AuthState = { mode: 'open', apiKey: null, csrfToken: null };

describe('dashboard sign-in helpers (web/src/auth)', () => {
  describe('authHeaders', () => {
    it('sends X-Xenon-CSRF on every cookie-authenticated mutation', () => {
      for (const method of ['POST', 'put', 'PATCH', 'DELETE']) {
        expect(authHeaders(cookie, method)).to.deep.equal({ 'X-Xenon-CSRF': 'csrf-123' });
      }
    });

    it('sends no CSRF header on reads, and never the API key header in cookie mode', () => {
      expect(authHeaders(cookie, 'GET')).to.deep.equal({});
      expect(authHeaders(cookie, undefined)).to.deep.equal({});
      expect(authHeaders(cookie, 'POST')).to.not.have.property('X-Xenon-API-Key');
    });

    it('sends the API key, and no CSRF, under key sign-in', () => {
      expect(authHeaders(key, 'POST')).to.deep.equal({ 'X-Xenon-API-Key': 'xk_abcdefgh_secret' });
      expect(authHeaders(key, 'GET')).to.deep.equal({ 'X-Xenon-API-Key': 'xk_abcdefgh_secret' });
    });

    it('sends no credential header in open development mode', () => {
      expect(authHeaders(open, 'POST')).to.deep.equal({});
    });

    it('keeps caller headers', () => {
      expect(authHeaders(cookie, 'POST', { 'Content-Type': 'application/json' })).to.deep.equal({
        'Content-Type': 'application/json',
        'X-Xenon-CSRF': 'csrf-123',
      });
    });
  });

  describe('mediaQuery / withMediaQuery (stream and media URLs)', () => {
    it('never puts a key in a URL, in any sign-in mode', () => {
      expect(mediaQuery({ session: 's1' })).to.equal('session=s1');
      expect(withMediaQuery('/x/screen')).to.equal('/x/screen');
      expect(withMediaQuery('/x/screen', { session: null, token: 'xst1.a.b' })).to.equal(
        '/x/screen?token=xst1.a.b',
      );
    });

    it('needs a stream token only under key sign-in', () => {
      expect(needsStreamToken(key)).to.equal(true);
      expect(needsStreamToken(cookie)).to.equal(false);
      expect(needsStreamToken(open)).to.equal(false);
    });
  });

  describe('parseWatchRoute', () => {
    it('reads a share link and nothing else', () => {
      expect(parseWatchRoute('#/watch/xst1.abc_-.d-e_f')).to.equal('xst1.abc_-.d-e_f');
      expect(parseWatchRoute('#/watch/xst1.abc.def/')).to.equal('xst1.abc.def');
      for (const bad of ['#/watch/', '#/watch/xk_abc', '#/watch/xst1.a', '#/invite/abc', '']) {
        expect(parseWatchRoute(bad), bad).to.equal(null);
      }
    });
  });

  describe('classifyFailure', () => {
    it('treats only 401 as signed out', () => {
      expect(classifyFailure(401, { error: 'Unauthorized' })).to.equal('unauthenticated');
      expect(classifyFailure(403, { error: 'Forbidden' })).to.equal('forbidden');
      expect(classifyFailure(500, null)).to.equal('other');
    });

    it('recognises the 403 of a legacy route that needs a platform administrator', () => {
      expect(classifyFailure(403, { error: 'Forbidden', permission: 'legacy:access' })).to.equal(
        'legacy-forbidden',
      );
      expect(classifyFailure(403, { error: 'Forbidden', permission: 'devices:control' })).to.equal(
        'forbidden',
      );
      expect(classifyFailure(403, 'not json')).to.equal('forbidden');
    });
  });

  it('errorMessage prefers the server error text', () => {
    expect(errorMessage(400, 'Bad Request', '{"error":"Password is too short"}')).to.equal(
      'Password is too short',
    );
    expect(errorMessage(502, 'Bad Gateway', '')).to.equal('Bad Gateway');
    expect(errorMessage(500, '', 'boom')).to.equal('boom');
  });

  it('parseLinkRoute reads only the invite and reset links the Hub builds', () => {
    expect(parseLinkRoute('#/invite/abc_DEF-123')).to.deep.equal({
      kind: 'invite',
      token: 'abc_DEF-123',
    });
    expect(parseLinkRoute('#/reset/tok')).to.deep.equal({ kind: 'reset', token: 'tok' });
    expect(parseLinkRoute('#/invite/')).to.equal(null);
    expect(parseLinkRoute('#/other/tok')).to.equal(null);
    expect(parseLinkRoute('#/invite/a/b')).to.equal(null);
    expect(parseLinkRoute('')).to.equal(null);
  });

  it('modeFromMe: a CSRF token means the cookie session won', () => {
    expect(modeFromMe({ csrfToken: 't', actor: { type: 'user' } }, 'stale-key')).to.equal('cookie');
    expect(modeFromMe({ actor: { type: 'user' } }, 'xk_key')).to.equal('key');
    expect(modeFromMe({ actor: { type: 'bootstrap' } }, null)).to.equal('open');
  });
});
