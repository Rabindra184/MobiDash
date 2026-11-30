/**
 * An agent's OAuth access token (`xoa_…`, docs/adr/0045) is a credential on `/xenon/mcp` only, as
 * a Bearer token; anywhere else, in any other header, and as a refresh token (`xor_…`) it is an
 * invalid credential that never falls through to the cookie or open dev mode.
 */
import { expect } from 'chai';
import type * as http from 'http';
import { extractCredential } from '../../src/auth/credentials';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import type { Principal } from '../../src/auth/principal';

const ACCESS = 'xoa_' + 'a'.repeat(43);
const REFRESH = 'xor_' + 'b'.repeat(43);

function req(headers: Record<string, string>, url: string): http.IncomingMessage {
  return { headers, url, method: 'POST' } as unknown as http.IncomingMessage;
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const AGENT: Principal = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: ['devices:read'],
  via: 'oauth',
  grantId: 'g1',
};

describe('OAuth access tokens as credentials (ADR-0045)', () => {
  it('reads a Bearer access token on /xenon/mcp', () => {
    for (const url of ['/xenon/mcp', '/xenon/mcp/', '/xenon/mcp?x=1']) {
      expect(extractCredential(req(bearer(ACCESS), url)), url).to.deep.equal({
        kind: 'oauth_token',
        token: ACCESS,
      });
    }
  });

  it('treats an access token anywhere else as an invalid credential, cookie or not', () => {
    for (const url of ['/xenon/api/v1/devices', '/wd/hub/session', '/xenon/mcpx', '/']) {
      const c = extractCredential(req({ ...bearer(ACCESS), cookie: 'xenon_session=browser' }, url));
      expect(c, url).to.deep.equal({ kind: 'invalid', source: 'authorization' });
    }
  });

  it('takes an access token only as Bearer, never in X-Xenon-API-Key or Basic', () => {
    expect(extractCredential(req({ 'x-xenon-api-key': ACCESS }, '/xenon/mcp'))).to.deep.equal({
      kind: 'invalid',
      source: 'header',
    });
    const basic = Buffer.from(`agent:${ACCESS}`).toString('base64');
    expect(extractCredential(req({ authorization: `Basic ${basic}` }, '/xenon/mcp'))).to.deep.equal(
      { kind: 'invalid', source: 'authorization' },
    );
  });

  it('never takes a refresh token as a credential, on /xenon/mcp included', () => {
    for (const url of ['/xenon/mcp', '/xenon/api/v1/devices', '/wd/hub/session']) {
      expect(extractCredential(req(bearer(REFRESH), url)), url).to.deep.equal({
        kind: 'invalid',
        source: 'authorization',
      });
    }
  });

  describe('the resolver', () => {
    const open = () =>
      new PrincipalResolver({
        bootstrapKey: null,
        devMode: true,
        oauth: { verifyAccessToken: async (t) => (t === ACCESS ? AGENT : null) },
      });

    it('resolves an access token through the OAuth verifier', async () => {
      expect(await open().resolve({ kind: 'oauth_token', token: ACCESS })).to.equal(AGENT);
      expect(await open().resolve({ kind: 'oauth_token', token: 'xoa_unknown' })).to.equal(null);
    });

    it('resolves an access token to nothing without a verifier', async () => {
      const r = new PrincipalResolver({ bootstrapKey: null, devMode: false });
      expect(await r.resolve({ kind: 'oauth_token', token: ACCESS })).to.equal(null);
    });

    it('never lets an OAuth token offered as a key fall through to open dev mode', async () => {
      // A stream socket's `{type: 'auth'}` hands the resolver a key without extractCredential.
      for (const token of [ACCESS, REFRESH]) {
        for (const source of ['message', 'bearer', 'header'] as const) {
          expect(await open().resolve({ kind: 'key', key: token, source }), source).to.equal(null);
        }
      }
      // The same open Hub still admits a caller with no credential, as before.
      expect((await open().resolve(null))?.via).to.equal('bootstrap');
    });

    it('is a 401 on /xenon/api and /wd/hub in open dev mode', async () => {
      for (const url of ['/xenon/api/v1/devices', '/wd/hub/session']) {
        expect(await open().resolveRequest(req(bearer(ACCESS), url)), url).to.equal(null);
      }
    });
  });
});
