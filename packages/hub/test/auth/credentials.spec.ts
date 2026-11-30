import { expect } from 'chai';
import type * as http from 'http';
import { extractCredential } from '../../src/auth/credentials';

function req(headers: Record<string, string> = {}, url = '/x'): http.IncomingMessage {
  return { headers, url } as unknown as http.IncomingMessage;
}

describe('extractCredential', () => {
  it('returns null when there is nothing', () => {
    expect(extractCredential(req())).to.equal(null);
  });

  it('reads the session cookie', () => {
    const c = extractCredential(req({ cookie: 'a=1; xenon_session=tok123; b=2' }));
    expect(c).to.deep.equal({ kind: 'cookie', token: 'tok123' });
  });

  it('reads X-Xenon-API-Key', () => {
    expect(extractCredential(req({ 'x-xenon-api-key': 'k1' }))).to.deep.equal({
      kind: 'key',
      key: 'k1',
      source: 'header',
    });
  });

  it('reads a bearer token', () => {
    expect(extractCredential(req({ authorization: 'Bearer k2' }))).to.deep.equal({
      kind: 'key',
      key: 'k2',
      source: 'bearer',
    });
  });

  it('reads the Basic password and ignores the username', () => {
    const b64 = Buffer.from('anyone:p:ass').toString('base64');
    expect(extractCredential(req({ authorization: `Basic ${b64}` }))).to.deep.equal({
      kind: 'key',
      key: 'p:ass',
      source: 'basic',
    });
  });

  it('never reads an API key from the URL, media paths included', () => {
    for (const url of [
      '/x?apiKey=k3',
      '/xenon/api/control/u1/stream?apiKey=k3',
      '/xenon/api/v1/devices/u1/screen?apiKey=k3',
      '/xenon/api/dashboard/session/s1/video?apiKey=k3',
    ]) {
      expect(extractCredential(req({}, url)), url).to.equal(null);
    }
  });

  it('reads ?token= only on a media path, with the target its path names', () => {
    expect(extractCredential(req({}, '/x?token=t3'))).to.equal(null);
    // Device logs and clipboards carry secrets: no stream token or share link reaches them.
    expect(
      extractCredential(req({}, '/xenon/api/v1/sessions/s1/device-log/live?token=t')),
    ).to.equal(null);
    expect(extractCredential(req({}, '/xenon/api/v1/sessions/s1/clipboard?token=t'))).to.equal(
      null,
    );
    // Nor does one reach the app's live traffic.
    expect(
      extractCredential(req({}, '/xenon/api/v1/sessions/s1/network/requests?token=t')),
    ).to.equal(null);
    expect(
      extractCredential(req({}, '/xenon/api/v1/devices/a%3Ab/screen?token=t&session=s')),
    ).to.deep.equal({
      kind: 'stream_token',
      token: 't',
      target: { target: 'screen', id: 'a:b' },
    });
    // The retired legacy media paths (control MJPEG stream, session video) take none.
    expect(extractCredential(req({}, '/xenon/api/control/u1/stream?token=t'))).to.equal(null);
    expect(extractCredential(req({}, '/xenon/api/dashboard/session/s1/video?token=t'))).to.equal(
      null,
    );
  });

  it('prefers header, then bearer, then basic, then a stream token, then the cookie', () => {
    const all = {
      cookie: 'xenon_session=c',
      'x-xenon-api-key': 'h',
      authorization: 'Bearer b',
    };
    expect(extractCredential(req(all, '/xenon/api/v1/devices/u1/screen?token=q'))).to.deep.equal({
      kind: 'key',
      key: 'h',
      source: 'header',
    });
    const { 'x-xenon-api-key': _h, ...noHeader } = all;
    expect(extractCredential(req(noHeader, '/xenon/api/v1/devices/u1/screen?token=q'))).to.include({
      source: 'bearer',
    });
    expect(
      extractCredential(
        req({ cookie: 'xenon_session=c' }, '/xenon/api/v1/devices/u1/screen?token=q'),
      ),
    ).to.include({ kind: 'stream_token' });
    expect(extractCredential(req({ cookie: 'xenon_session=c' }, '/x?token=q'))).to.deep.equal({
      kind: 'cookie',
      token: 'c',
    });
  });

  it('drops the session cookie when an explicit key is present (no fallback)', () => {
    const c = extractCredential(req({ cookie: 'xenon_session=tok', 'x-xenon-api-key': 'xk_k' }));
    expect(c).to.deep.equal({ kind: 'key', key: 'xk_k', source: 'header' });
  });

  describe('?token= only on media paths (anchored allow-list)', () => {
    const at = (url: string, method = 'GET', originalUrl?: string) =>
      ({ headers: {}, url, method, originalUrl }) as unknown as http.IncomingMessage;
    const q = '?token=k&session=s';

    it('accepts it (GET only) on the stream WebSocket', () => {
      for (const path of [
        '/xenon/api/v1/devices/emulator-5554/screen',
        '/xenon/api/v1/devices/00008110-ABC/screen',
      ]) {
        expect(extractCredential(at(path + q)), path).to.deep.include({
          kind: 'stream_token',
          token: 'k',
        });
        expect(extractCredential(at(path + q, 'HEAD')), path).to.equal(null);
      }
    });

    it('matches the full path when mounted under a prefix (Express originalUrl)', () => {
      const r = at(`/devices/u1/screen${q}`, 'GET', `/xenon/api/v1/devices/u1/screen${q}`);
      expect(extractCredential(r)).to.include({ kind: 'stream_token' });
      const other = at(`/v1/me${q}`, 'GET', `/xenon/api/v1/me${q}`);
      expect(extractCredential(other)).to.equal(null);
    });

    it('ignores it anywhere else, on other methods and on look-alike paths', () => {
      for (const url of [
        '/xenon/api/v1/me',
        '/xenon/api/v1/api-keys',
        '/xenon/api/nodes',
        '/xenon/api/v1/devices/u1/screen/start',
        '/xenon/api/v1/devices/u1/screen/',
        '/xenon/api/v1/devices/u1/screen/extra',
        '/xenon/api/v1/devices//screen',
        '/prefix/xenon/api/v1/devices/u1/screen',
        '/wd/hub/session',
        '/socket.io/',
        // Retired with the legacy path (XEN-070).
        '/xenon/api/control/u1/stream',
        '/xenon/api/dashboard/session/s1/video',
      ]) {
        expect(extractCredential(at(url + q)), url).to.equal(null);
      }
      expect(extractCredential(at('/xenon/api/v1/devices/u1/screen' + q, 'POST'))).to.equal(null);
    });

    it('matches the raw path the router sees, never a dot-segment-normalised one', () => {
      for (const url of [
        '/wd/hub/session/x/../../../../xenon/api/v1/devices/u1/screen',
        '/xenon/api/v1/me/../devices/u1/screen',
        '/xenon/api/v1/me/%2e%2e/devices/u1/screen',
        '/xenon/api/v1/me/%2E%2E/devices/u1/screen',
        '/xenon/api/v1/me\\..\\devices/u1/screen',
        '/xenon/api/v1/devices/./u1/screen',
      ]) {
        expect(extractCredential(at(url + q)), url).to.equal(null);
      }
    });
  });

  it('ignores an empty session cookie', () => {
    expect(extractCredential(req({ cookie: 'xenon_session=' }))).to.equal(null);
  });

  describe('a present but malformed explicit credential is a failed credential, never the cookie', () => {
    const cookie = 'xenon_session=good';
    const basic = (raw: string) => `Basic ${Buffer.from(raw).toString('base64')}`;
    for (const [name, headers] of [
      ['an empty X-Xenon-API-Key', { 'x-xenon-api-key': '' }],
      ['an empty Bearer', { authorization: 'Bearer ' }],
      ['Bearer with two tokens', { authorization: 'Bearer a b' }],
      ['Basic with an empty password', { authorization: basic('user:') }],
      ['Basic with no colon', { authorization: basic('justuser') }],
      ['Basic that is not base64 text', { authorization: 'Basic !!!' }],
      ['an unknown scheme', { authorization: 'Digest username="x"' }],
      ['a bare Authorization value', { authorization: 'xk_abc' }],
    ] as const) {
      it(name, () => {
        const c = extractCredential(req({ ...headers, cookie }));
        expect(c, name).to.deep.include({ kind: 'invalid' });
        expect(extractCredential(req({ ...headers }))).to.deep.include({ kind: 'invalid' });
      });
    }
  });

  it('treats a URL that cannot be parsed as having no query credential', () => {
    for (const url of [
      '//?token=x',
      'http://[?token=x',
      '//xenon/api/v1/devices/u1/screen?token=x',
      'http://hub/xenon/api/v1/devices/u1/screen?token=x',
    ]) {
      const r = { headers: {}, url } as any;
      expect(extractCredential(r), url).to.equal(null);
    }
  });
});
