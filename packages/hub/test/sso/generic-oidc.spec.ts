/** Generic OpenID Connect (ADR-0054): discovery, the address guard and every token check. */
import { expect } from 'chai';
import { IdpKeySets, discover, verifyGenericIdToken } from '../../src/sso/genericOidc';
import { idpUrlProblem } from '../../src/sso/guardedHttp';
import { SsoError } from '../../src/sso/oidc';
import { FakeOidc, OIDC_CLIENT_ID } from '../support/FakeOidc';

describe('generic OpenID Connect (ADR-0054)', () => {
  let idp: FakeOidc;
  before(async () => {
    idp = new FakeOidc();
    await idp.start();
  });
  after(() => idp.stop());
  afterEach(() => {
    idp.discoveryOverride = {};
    idp.redirectDiscovery = false;
  });

  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof SsoError ? e.code : String((e as Error).message);
    }
    return 'ok';
  };

  describe('the address guard', () => {
    it('wants https, and plain http only to a loopback host when private addresses are allowed', () => {
      expect(idpUrlProblem('https://acme.okta.com', false, true)).to.equal(null);
      expect(idpUrlProblem('http://acme.okta.com', true, true)).to.match(/https/);
      expect(idpUrlProblem('http://127.0.0.1:8080/realms/x', false, true)).to.match(/https/);
      expect(idpUrlProblem('http://127.0.0.1:8080/realms/x', true, true)).to.equal(null);
      expect(idpUrlProblem('https://10.0.0.5/realms/x', false, true)).to.match(/private/);
      expect(idpUrlProblem('https://169.254.169.254/x', false, true)).to.match(/private/);
      expect(idpUrlProblem('https://u:p@acme.okta.com', false, true)).to.match(/user name/);
      expect(idpUrlProblem('https://acme.okta.com?x=1', false, true)).to.match(/query/);
      expect(idpUrlProblem('not a url', false, true)).to.match(/URL/);
    });
  });

  describe('discovery', () => {
    it('keeps a document that names this issuer exactly', async () => {
      const d = await discover(idp.issuer, true);
      expect(d.tokenEndpoint).to.equal(`${idp.issuer}/protocol/openid-connect/token`);
    });

    it('refuses an issuer it cannot reach without the private-address opt-in', async () => {
      expect(await codeOf(discover(idp.issuer, false))).to.equal('bad_issuer');
    });

    it('refuses a document whose issuer differs, even by a trailing slash', async () => {
      idp.discoveryOverride = { issuer: `${idp.issuer}/` };
      expect(await codeOf(discover(idp.issuer, true))).to.equal('bad_issuer');
      idp.discoveryOverride = { issuer: 'https://evil.example' };
      expect(await codeOf(discover(idp.issuer, true))).to.equal('bad_issuer');
    });

    it('refuses endpoints at unusable addresses', async () => {
      idp.discoveryOverride = { jwks_uri: 'http://169.254.169.254/keys' };
      expect(await codeOf(discover(idp.issuer, true))).to.equal('bad_issuer');
    });

    it('never follows a redirect', async () => {
      idp.redirectDiscovery = true;
      expect(await codeOf(discover(idp.issuer, true))).to.equal('exchange_failed');
    });
  });

  describe('ID tokens', () => {
    const keys = new IdpKeySets();
    const verify = (idToken: string, over: Partial<{ nonce: string; rolesClaim: string }> = {}) =>
      verifyGenericIdToken({
        idToken,
        issuer: idp.issuer,
        clientId: OIDC_CLIENT_ID,
        nonce: over.nonce ?? 'n1',
        rolesClaim: over.rolesClaim ?? 'groups',
        keys: (fresh) => keys.get(`${idp.issuer}/protocol/openid-connect/certs`, true, fresh),
      });
    const good = { sub: 'user-1', nonce: 'n1', groups: ['xenon-admins', 7], email: 'a@b.io' };

    it('reads the subject and the roles claim, keyed on the issuer', async () => {
      const c = await verify(await idp.issue(good));
      expect(c).to.deep.include({ oid: 'user-1', tid: idp.issuer, email: 'a@b.io' });
      expect(c.roles).to.deep.equal(['xenon-admins']);
      const one = await verify(await idp.issue({ ...good, groups: 'xenon-viewers' }));
      expect(one.roles).to.deep.equal(['xenon-viewers']);
      const none = await verify(await idp.issue(good), { rolesClaim: 'roles' });
      expect(none.roles).to.deep.equal([]);
    });

    it('refuses a wrong issuer, audience, nonce or a missing subject', async () => {
      expect(await codeOf(verify(await idp.issue(good, { issuer: `${idp.issuer}/` })))).to.equal(
        'bad_issuer',
      );
      expect(await codeOf(verify(await idp.issue(good, { audience: 'someone-else' })))).to.equal(
        'bad_audience',
      );
      expect(await codeOf(verify(await idp.issue(good), { nonce: 'other' }))).to.equal('bad_nonce');
      const { sub: _sub, ...noSub } = good;
      expect(await codeOf(verify(await idp.issue(noSub)))).to.not.equal('ok');
    });

    it('wants azp to be the client when there are several audiences', async () => {
      const several = [OIDC_CLIENT_ID, 'api://other'];
      expect(await codeOf(verify(await idp.issue(good, { audience: several })))).to.equal(
        'bad_audience',
      );
      expect(
        await codeOf(verify(await idp.issue(good, { audience: several, azp: OIDC_CLIENT_ID }))),
      ).to.equal('ok');
    });

    it('refuses alg none, an HMAC signed with the client secret, and an unknown key', async () => {
      expect(await codeOf(verify(await idp.issue(good, { unsigned: true })))).to.equal(
        'bad_signature',
      );
      expect(await codeOf(verify(await idp.issue(good, { hmacWithClientSecret: true })))).to.equal(
        'bad_signature',
      );
      expect(await codeOf(verify(await idp.issue(good, { signWithOtherKey: true })))).to.equal(
        'bad_signature',
      );
    });

    it('refuses an expired token, one without exp, and one issued in the future', async () => {
      const now = Math.floor(Date.now() / 1000);
      expect(await codeOf(verify(await idp.issue(good, { expiresAt: now - 3600 })))).to.equal(
        'expired',
      );
      expect(await codeOf(verify(await idp.issue(good, { omit: ['exp'] })))).to.not.equal('ok');
      expect(await codeOf(verify(await idp.issue(good, { issuedAt: now + 3600 })))).to.equal(
        'bad_signature',
      );
    });
  });
});
