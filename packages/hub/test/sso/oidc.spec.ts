import { expect } from 'chai';
import { createHash } from 'crypto';
import { SignJWT, exportSPKI } from 'jose';
import { FakeEntra, FAKE_CLIENT_ID } from '../support/FakeEntra';
import {
  authorizeUrl,
  exchangeCode,
  makePkce,
  remoteJwks,
  verifyIdToken,
  SsoError,
} from '../../src/sso/oidc';

describe('Entra OIDC core', () => {
  const entra = new FakeEntra();
  let baseUrl: string;
  const nonce = 'nonce-abc';
  const claims = {
    oid: 'oid-1',
    email: 'a@example.com',
    name: 'Ada',
    roles: ['Xenon.Admin'],
    nonce,
  };

  before(async () => {
    ({ baseUrl } = await entra.start());
  });
  after(() => entra.stop());

  const verify = (idToken: string, over: Record<string, unknown> = {}) =>
    verifyIdToken({
      idToken,
      tenantId: entra.tenantId,
      clientId: FAKE_CLIENT_ID,
      nonce,
      jwks: entra.jwks(),
      ...over,
    });

  async function codeOf(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (e) {
      expect(e).to.be.instanceOf(SsoError);
      return (e as SsoError).code;
    }
    throw new Error('expected a rejection');
  }

  it('accepts a valid token', async () => {
    const out = await verify(await entra.issue(claims));
    expect(out).to.deep.equal({
      oid: 'oid-1',
      tid: entra.tenantId,
      email: 'a@example.com',
      name: 'Ada',
      roles: ['Xenon.Admin'],
    });
  });

  it("rejects another tenant's tid", async () => {
    expect(await codeOf(verify(await entra.issue({ ...claims, tid: 'other-tenant' })))).to.equal(
      'bad_tenant',
    );
  });

  it('rejects a wrong issuer', async () => {
    const t = await entra.issue(claims, { issuer: 'https://login.microsoftonline.com/x/v2.0' });
    expect(await codeOf(verify(t))).to.equal('bad_issuer');
  });

  it('rejects a wrong audience', async () => {
    expect(await codeOf(verify(await entra.issue(claims, { audience: 'someone-else' })))).to.equal(
      'bad_audience',
    );
  });

  it('rejects a wrong nonce', async () => {
    expect(await codeOf(verify(await entra.issue({ ...claims, nonce: 'replayed' })))).to.equal(
      'bad_nonce',
    );
  });

  it('rejects an expired token but allows 60s skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const within = await entra.issue(claims, { expiresAt: now - 30 });
    expect((await verify(within)).oid).to.equal('oid-1');
    const beyond = await entra.issue(claims, { expiresAt: now - 120 });
    expect(await codeOf(verify(beyond))).to.equal('expired');
  });

  it('rejects a token signed by another key', async () => {
    const t = await entra.issue(claims, { signWithOtherKey: true });
    expect(await codeOf(verify(t))).to.equal('bad_signature');
  });

  it('rejects a token without an oid', async () => {
    const { oid: _oid, ...rest } = claims;
    expect(await codeOf(verify(await entra.issue(rest)))).to.equal('missing_oid');
  });

  it('rejects a token with no exp', async () => {
    expect(await codeOf(verify(await entra.issue(claims, { omit: ['exp'] })))).to.equal('expired');
  });

  it('rejects a token with no iat', async () => {
    await codeOf(verify(await entra.issue(claims, { omit: ['iat'] })));
  });

  it('rejects a future iat beyond the 60s skew but allows 30s', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await verify(await entra.issue(claims, { issuedAt: now + 30 }))).oid).to.equal('oid-1');
    await codeOf(verify(await entra.issue(claims, { issuedAt: now + 300 })));
  });

  it('rejects an alg none token', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const t = `${b64({ alg: 'none' })}.${b64({
      ...claims,
      tid: entra.tenantId,
      iss: `https://login.microsoftonline.com/${entra.tenantId}/v2.0`,
      aud: FAKE_CLIENT_ID,
      iat: now,
      exp: now + 3600,
    })}.`;
    expect(await codeOf(verify(t))).to.equal('bad_signature');
  });

  it('rejects an HS256 token signed with the public key as the secret', async () => {
    const pem = await exportSPKI((await entra.publicKey()) as never);
    const now = Math.floor(Date.now() / 1000);
    const t = await new SignJWT({ ...claims, tid: entra.tenantId })
      .setProtectedHeader({ alg: 'HS256', kid: 'fake-kid-1' })
      .setIssuer(`https://login.microsoftonline.com/${entra.tenantId}/v2.0`)
      .setAudience(FAKE_CLIENT_ID)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(new TextEncoder().encode(pem));
    expect(await codeOf(verify(t))).to.equal('bad_signature');
  });

  for (const bad of ['..', 'common', 'organizations', 'abc/../x']) {
    it(`refuses tenant "${bad}" before building any URL or issuer`, async () => {
      const t = await entra.issue(claims);
      expect(await codeOf(verify(t, { tenantId: bad }))).to.equal('bad_tenant');
      expect(() =>
        authorizeUrl({
          tenantId: bad,
          clientId: 'c',
          redirectUri: 'https://h/cb',
          state: 's',
          nonce: 'n',
          challenge: 'c',
        }),
      ).to.throw(SsoError);
      expect(() => remoteJwks(bad)).to.throw(SsoError);
      expect(
        await codeOf(
          exchangeCode({
            tenantId: bad,
            clientId: 'c',
            clientSecret: 's',
            redirectUri: 'https://h/cb',
            code: 'x',
            verifier: 'y',
            authorityBase: baseUrl,
          }),
        ),
      ).to.equal('bad_tenant');
    });
  }

  it('pkce challenge is the S256 of the verifier', () => {
    const { verifier, challenge } = makePkce();
    expect(verifier.length).to.be.at.least(43);
    expect(challenge).to.equal(createHash('sha256').update(verifier).digest('base64url'));
    expect(makePkce().verifier).to.not.equal(verifier);
  });

  it('authorize URL carries state, nonce, challenge and the tenant path', () => {
    const u = new URL(
      authorizeUrl({
        tenantId: entra.tenantId,
        clientId: FAKE_CLIENT_ID,
        redirectUri: 'https://hub.example.com/xenon/api/v1/auth/sso/callback',
        state: 'st',
        nonce: 'no',
        challenge: 'ch',
        loginHint: 'a@example.com',
      }),
    );
    expect(u.origin).to.equal('https://login.microsoftonline.com');
    expect(u.pathname).to.equal(`/${entra.tenantId}/oauth2/v2.0/authorize`);
    const q = u.searchParams;
    expect(q.get('state')).to.equal('st');
    expect(q.get('nonce')).to.equal('no');
    expect(q.get('code_challenge')).to.equal('ch');
    expect(q.get('code_challenge_method')).to.equal('S256');
    expect(q.get('response_type')).to.equal('code');
    expect(q.get('scope')).to.equal('openid profile email');
    expect(q.get('client_id')).to.equal(FAKE_CLIENT_ID);
    expect(q.get('login_hint')).to.equal('a@example.com');
  });

  it('exchanges a code at the token endpoint with the verifier and secret', async () => {
    entra.nextIdToken = await entra.issue(claims);
    const out = await exchangeCode({
      tenantId: entra.tenantId,
      clientId: FAKE_CLIENT_ID,
      clientSecret: 's3cret',
      redirectUri: 'https://hub.example.com/cb',
      code: 'the-code',
      verifier: 'the-verifier',
      authorityBase: baseUrl,
    });
    expect(out.idToken).to.equal(entra.nextIdToken);
    expect(entra.lastTokenRequest!.get('grant_type')).to.equal('authorization_code');
    expect(entra.lastTokenRequest!.get('code_verifier')).to.equal('the-verifier');
    expect(entra.lastTokenRequest!.get('client_secret')).to.equal('s3cret');
  });

  it('a refused code exchange throws without echoing the response body', async () => {
    entra.nextIdToken = null;
    const err = await exchangeCode({
      tenantId: entra.tenantId,
      clientId: FAKE_CLIENT_ID,
      clientSecret: 's3cret',
      redirectUri: 'https://hub.example.com/cb',
      code: 'x',
      verifier: 'y',
      authorityBase: baseUrl,
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).to.be.instanceOf(SsoError);
    expect(err!.message).to.not.include('s3cret');
  });
});
