import { expect } from 'chai';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, type Principal } from '../../src/auth/principal';

const user: Principal = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};

describe('PrincipalResolver', () => {
  const key = (k: string) => ({ kind: 'key', key: k, source: 'header' }) as const;

  it('resolves the bootstrap key', async () => {
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });
    expect(await r.resolve(key('boot'))).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('rejects a wrong key', async () => {
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });
    expect(await r.resolve(key('nope'))).to.equal(null);
  });

  it('rejects a null credential when a bootstrap key is set, even in dev mode', async () => {
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: true });
    expect(await r.resolve(null)).to.equal(null);
  });

  it('gives the bootstrap principal to everyone in dev mode with no key', async () => {
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: true });
    expect(await r.resolve(null)).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('in dev mode with no key, a legacy (non xk_) key string is the bootstrap principal', async () => {
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: true });
    expect(await r.resolve(key('stale'))).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('in dev mode with no key, an xk_ key goes strictly to the verifier', async () => {
    const none = new PrincipalResolver({ bootstrapKey: null, devMode: true });
    expect(await none.resolve(key('xk_revoked'))).to.equal(null);
    const keys = { verify: async () => null };
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: true, keys });
    expect(await r.resolve(key('xk_revoked'))).to.equal(null);
  });

  it('in dev mode with no key, a cookie goes strictly to the session verifier', async () => {
    const none = new PrincipalResolver({ bootstrapKey: null, devMode: true });
    expect(await none.resolve({ kind: 'cookie', token: 'stale' })).to.equal(null);
    const sessions = { verify: async (t: string) => (t === 'good' ? user : null) };
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: true, sessions });
    expect(await r.resolve({ kind: 'cookie', token: 'stale' })).to.equal(null);
    expect(await r.resolve({ kind: 'cookie', token: 'good' })).to.equal(user);
  });

  it('in dev mode with no key, still prefers a key the verifier knows', async () => {
    const keys = { verify: async (k: string) => (k === 'xk_good' ? user : null) };
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: true, keys });
    expect(await r.resolve(key('xk_good'))).to.equal(user);
  });

  it('rejects when there is no key and not dev mode', async () => {
    const r = new PrincipalResolver({ bootstrapKey: null, devMode: false });
    expect(await r.resolve(null)).to.equal(null);
  });

  it('consults the key verifier for non-bootstrap keys', async () => {
    const seen: string[] = [];
    const keys = {
      verify: async (k: string) => {
        seen.push(k);
        return k === 'xk_good' ? user : null;
      },
    };
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, keys });
    expect(await r.resolve(key('xk_good'))).to.equal(user);
    expect(await r.resolve(key('xk_bad'))).to.equal(null);
    expect(seen).to.deep.equal(['xk_good', 'xk_bad']);
  });

  it('does not consult the verifier for the bootstrap key', async () => {
    const keys = {
      verify: async () => {
        throw new Error('should not be called');
      },
    };
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, keys });
    expect(await r.resolve(key('boot'))).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });

  it('resolves cookies through the session verifier, null without one', async () => {
    const sessions = { verify: async (t: string) => (t === 'good' ? user : null) };
    const withS = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, sessions });
    expect(await withS.resolve({ kind: 'cookie', token: 'good' })).to.equal(user);
    expect(await withS.resolve({ kind: 'cookie', token: 'bad' })).to.equal(null);
    const without = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });
    expect(await without.resolve({ kind: 'cookie', token: 'good' })).to.equal(null);
  });

  describe('a session cookie together with an API key (ruling 1)', () => {
    const cookieUser: Principal = {
      ...user,
      actor: { type: 'user', id: 'cookie-user' },
      via: 'cookie',
    };
    const sessions = { verify: async (t: string) => (t === 'good' ? cookieUser : null) };
    const keys = { verify: async (k: string) => (k === 'xk_good' ? user : null) };
    const withKey = (token: string, k: string) =>
      ({ kind: 'cookie', token, fallback: { kind: 'key', key: k, source: 'header' } }) as const;

    it('resolves through the key when the cookie no longer verifies', async () => {
      const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, sessions, keys });
      expect(await r.resolve(withKey('stale', 'xk_good'))).to.equal(user);
      expect(await r.resolve(withKey('stale', 'boot'))).to.deep.equal(BOOTSTRAP_PRINCIPAL);
    });

    it('lets a cookie that verifies win over the key', async () => {
      const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, sessions, keys });
      expect(await r.resolve(withKey('good', 'xk_good'))).to.equal(cookieUser);
    });

    it('stays null when both fail, even in dev mode with no bootstrap key', async () => {
      const r = new PrincipalResolver({ bootstrapKey: null, devMode: true, sessions, keys });
      expect(await r.resolve(withKey('stale', 'xk_bad'))).to.equal(null);
      expect(await r.resolve({ kind: 'cookie', token: 'stale' })).to.equal(null);
    });

    it('does not fall through to the key when the session verifier throws', async () => {
      const broken = {
        verify: async () => {
          throw new Error('db down');
        },
      };
      const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, sessions: broken });
      let err: Error | undefined;
      await r.resolve(withKey('any', 'boot')).catch((e) => (err = e));
      expect(err?.message).to.equal('db down');
    });

    it('resolveRequest uses the key beside a stale cookie', async () => {
      const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false, sessions, keys });
      const req = {
        headers: { cookie: 'xenon_session=stale', 'x-xenon-api-key': 'xk_good' },
        url: '/',
      } as any;
      expect(await r.resolveRequest(req)).to.equal(user);
    });
  });

  it('returns null for a non-bootstrap key when no verifier is given', async () => {
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });
    expect(await r.resolve(key('xk_any'))).to.equal(null);
  });

  it('resolveRequest extracts then resolves', async () => {
    const r = new PrincipalResolver({ bootstrapKey: 'boot', devMode: false });
    const req = { headers: { 'x-xenon-api-key': 'boot' }, url: '/' } as any;
    expect(await r.resolveRequest(req)).to.deep.equal(BOOTSTRAP_PRINCIPAL);
  });
});
