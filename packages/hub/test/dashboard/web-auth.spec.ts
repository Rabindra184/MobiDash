import { expect } from 'chai';
import {
  authHeaders,
  classifyFailure,
  errorMessage,
  gateRouteFromHash,
  mediaQuery,
  modeFromMe,
  needsStreamToken,
  parseLinkRoute,
  parseWatchRoute,
  readGatePhase,
  signInErrorText,
  stripGateHash,
  withMediaQuery,
  type AuthState,
} from '../../web/src/auth';

const cookie: AuthState = { mode: 'cookie', apiKey: null, csrfToken: 'csrf-123' };
const key: AuthState = { mode: 'key', apiKey: 'xk_abcdefgh_secret', csrfToken: null };
const open: AuthState = { mode: 'open', apiKey: null, csrfToken: null };

describe('dashboard sign-in helpers (web/src/auth)', () => {
  describe('signInErrorText', () => {
    it("shows the Hub's sentence rather than its code", () => {
      const err = Object.assign(new Error('ip_not_allowed'), {
        detail: 'Your organisation does not allow sign-in from this network address',
      });
      expect(signInErrorText(err)).to.equal(
        'Your organisation does not allow sign-in from this network address',
      );
    });

    it("keeps the error's own text when the Hub sent only that", () => {
      expect(signInErrorText(new Error('Too many sign-in attempts'))).to.equal(
        'Too many sign-in attempts',
      );
      expect(signInErrorText('boom')).to.equal('boom');
    });
  });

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
      expect(classifyFailure(401)).to.equal('unauthenticated');
      expect(classifyFailure(403)).to.equal('forbidden');
      expect(classifyFailure(500)).to.equal('other');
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

  describe('gateRouteFromHash', () => {
    it('opens the invitation or reset page for a one-time link', () => {
      expect(gateRouteFromHash('#/invite/abc_DEF-123')).to.deep.equal({
        kind: 'link',
        link: { kind: 'invite', token: 'abc_DEF-123' },
      });
      expect(gateRouteFromHash('#/reset/tok')).to.deep.equal({
        kind: 'link',
        link: { kind: 'reset', token: 'tok' },
      });
    });

    it("opens the SSO result page for the Hub's SSO redirects", () => {
      expect(gateRouteFromHash('#/sso-denied?reason=no_role')).to.deep.equal({
        kind: 'sso',
        route: { kind: 'denied', reason: 'no_role' },
      });
      expect(gateRouteFromHash('#/sso-test?role=engineer&claims=a,b')).to.deep.equal({
        kind: 'sso',
        route: { kind: 'test', role: 'engineer', claims: ['a', 'b'], email: 'ok' },
      });
    });

    it('answers null for a page, a share link or no hash, so the gate probes the sign-in', () => {
      for (const hash of ['', '#', '#/', '#/devices', '#/watch/tok', '#/oauth/consent/x']) {
        expect(gateRouteFromHash(hash), hash).to.equal(null);
      }
    });
  });

  describe('readGatePhase and stripGateHash', () => {
    const fakeWindow = (hash: string) => {
      const win = {
        location: { hash, pathname: '/xenon/', search: '?a=1' },
        replaced: [] as string[],
        history: {
          replaceState(_data: unknown, _unused: string, url: string) {
            win.replaced.push(url);
            win.location.hash = '';
          },
        },
      };
      return win;
    };

    // React StrictMode runs a state initializer twice and keeps the second result; a read that
    // stripped the hash left the second run with nothing (an invitation opened as sign-in).
    it('reads a link twice without stripping it', () => {
      const win = fakeWindow('#/invite/abc');
      const link = { kind: 'link', link: { kind: 'invite', token: 'abc' } };
      expect(readGatePhase(win)).to.deep.equal(link);
      expect(readGatePhase(win)).to.deep.equal(link);
      expect(win.replaced).to.deep.equal([]);
    });

    it('strips the hash only when asked, keeping the path and query', () => {
      const win = fakeWindow('#/reset/tok');
      stripGateHash(win);
      expect(win.replaced).to.deep.equal(['/xenon/?a=1']);
      expect(readGatePhase(win)).to.deep.equal({ kind: 'probing' });
    });
  });

  it('modeFromMe: a CSRF token means the cookie session won', () => {
    expect(modeFromMe({ csrfToken: 't', actor: { type: 'user' } }, 'stale-key')).to.equal('cookie');
    expect(modeFromMe({ actor: { type: 'user' } }, 'xk_key')).to.equal('key');
    expect(modeFromMe({ actor: { type: 'bootstrap' } }, null)).to.equal('open');
  });
});
