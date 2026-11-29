import { expect } from 'chai';
import { parseConfig, HubConfig } from '../src/config';

describe('Hub Config', () => {
  it('should parse valid environment into a typed config', () => {
    const env = {
      XENON_PORT:         '4723',
      XENON_DB_PROVIDER:  'sqlite',
      DATABASE_URL:       'file:./test.db',
      XENON_NODE_TOKEN:   '',
      XENON_API_KEY:      '',
      XENON_ALLOWED_ORIGINS: 'http://localhost:3000',
    };
    const config = parseConfig(env);
    expect(config.port).to.equal(4723);
    expect(config.dbProvider).to.equal('sqlite');
    expect(config.nodeToken).to.equal(null);
  });

  it('reads XENON_NODE_TOKEN as the shared Node enrollment token', () => {
    const env = {
      XENON_PORT:        '4723',
      XENON_DB_PROVIDER: 'postgresql',
      DATABASE_URL:      'postgresql://user:pass@localhost/xenon',
      XENON_NODE_TOKEN:  'secret-token',
      XENON_API_KEY:     '',
      XENON_ALLOWED_ORIGINS: '',
    };
    const config = parseConfig(env);
    expect(config.nodeToken).to.equal('secret-token');
  });

  it('derives devMode from NODE_ENV', () => {
    const env = { DATABASE_URL: 'file:./test.db' };
    expect(parseConfig(env).devMode).to.be.true;
    expect(parseConfig({ ...env, NODE_ENV: 'development' }).devMode).to.be.true;
    expect(parseConfig({ ...env, NODE_ENV: 'production' }).devMode).to.be.false;
  });

  it('trusts forwarded headers only when XENON_TRUST_PROXY is set', () => {
    const env = { DATABASE_URL: 'file:./test.db' };
    expect(parseConfig(env).trustProxy).to.equal(false);
    expect(parseConfig({ ...env, XENON_TRUST_PROXY: 'false' }).trustProxy).to.equal(false);
    expect(parseConfig({ ...env, XENON_TRUST_PROXY: 'true' }).trustProxy).to.equal(true);
    expect(parseConfig({ ...env, XENON_TRUST_PROXY: '1' }).trustProxy).to.equal(true);
  });

  it('should throw if DATABASE_URL is missing', () => {
    const env = { XENON_PORT: '4723', XENON_DB_PROVIDER: 'sqlite' };
    expect(() => parseConfig(env as any)).to.throw('DATABASE_URL');
  });
});
