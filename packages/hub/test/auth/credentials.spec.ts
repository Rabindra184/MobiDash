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

  it('ignores ?apiKey= unless allowQuery', () => {
    const r = req({}, '/x?apiKey=k3');
    expect(extractCredential(r)).to.equal(null);
    expect(extractCredential(r, { allowQuery: true })).to.deep.equal({
      kind: 'key',
      key: 'k3',
      source: 'query',
    });
  });

  it('prefers header, then bearer, then basic, then query, then the cookie', () => {
    const all = {
      cookie: 'xenon_session=c',
      'x-xenon-api-key': 'h',
      authorization: 'Bearer b',
    };
    expect(extractCredential(req(all, '/x?apiKey=q'), { allowQuery: true })).to.deep.equal({
      kind: 'key',
      key: 'h',
      source: 'header',
    });
    const { 'x-xenon-api-key': _h, ...noHeader } = all;
    expect(extractCredential(req(noHeader, '/x?apiKey=q'), { allowQuery: true })).to.include({
      source: 'bearer',
    });
    expect(
      extractCredential(req({ cookie: 'xenon_session=c' }, '/x?apiKey=q'), { allowQuery: true }),
    ).to.include({ source: 'query' });
    expect(extractCredential(req({ cookie: 'xenon_session=c' }, '/x?apiKey=q'))).to.deep.equal({
      kind: 'cookie',
      token: 'c',
    });
  });

  it('drops the session cookie when an explicit key is present (no fallback)', () => {
    const c = extractCredential(req({ cookie: 'xenon_session=tok', 'x-xenon-api-key': 'xk_k' }));
    expect(c).to.deep.equal({ kind: 'key', key: 'xk_k', source: 'header' });
  });

  it('ignores empty and malformed values', () => {
    expect(extractCredential(req({ authorization: 'Bearer ' }))).to.equal(null);
    expect(extractCredential(req({ authorization: 'Basic !!!' }))).to.equal(null);
    expect(extractCredential(req({ cookie: 'xenon_session=' }))).to.equal(null);
  });

  it('treats a URL that cannot be parsed as having no query credential', () => {
    for (const url of ['//?apiKey=x', 'http://[?apiKey=x']) {
      const r = { headers: {}, url } as any;
      expect(extractCredential(r, { allowQuery: true })).to.equal(null);
    }
  });
});
