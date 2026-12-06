import { expect } from 'chai';
import { parseConfig, HubConfig } from '../src/config';

describe('Hub Config', () => {
  it('should parse valid environment into a typed config', () => {
    const env = {
      XENON_PORT: '4723',
      XENON_DB_PROVIDER: 'sqlite',
      DATABASE_URL: 'file:./test.db',
      XENON_NODE_TOKEN: '',
      XENON_API_KEY: '',
      XENON_ALLOWED_ORIGINS: 'http://localhost:3000',
    };
    const config = parseConfig(env);
    expect(config.port).to.equal(4723);
    expect(config.dbProvider).to.equal('sqlite');
    expect(config.nodeToken).to.equal(null);
  });

  it('reads XENON_NODE_TOKEN as the shared Node enrollment token', () => {
    const env = {
      XENON_PORT: '4723',
      XENON_DB_PROVIDER: 'postgresql',
      DATABASE_URL: 'postgresql://user:pass@localhost/xenon',
      XENON_NODE_TOKEN: 'secret-token',
      XENON_API_KEY: '',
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

  it("reads an agent sign-in's refresh limits, 30 and 90 days by default (ADR-0045)", () => {
    const env = { DATABASE_URL: 'file:./test.db' };
    expect(parseConfig(env).mcpRefreshIdleDays).to.equal(30);
    expect(parseConfig(env).mcpRefreshMaxDays).to.equal(90);
    const set = parseConfig({
      ...env,
      XENON_MCP_REFRESH_IDLE_DAYS: '7',
      XENON_MCP_REFRESH_MAX_DAYS: '14',
    });
    expect([set.mcpRefreshIdleDays, set.mcpRefreshMaxDays]).to.deep.equal([7, 14]);
    for (const bad of ['0', '-1', '1.5', 'a month']) {
      expect(() => parseConfig({ ...env, XENON_MCP_REFRESH_IDLE_DAYS: bad }), bad).to.throw(
        'XENON_MCP_REFRESH_IDLE_DAYS',
      );
      expect(() => parseConfig({ ...env, XENON_MCP_REFRESH_MAX_DAYS: bad }), bad).to.throw(
        'XENON_MCP_REFRESH_MAX_DAYS',
      );
    }
  });

  it('XENON_MANUAL_SESSION_GRACE_HOURS defaults to 24, accepts 0 and 168, refuses -1, 169 and text', () => {
    const env = { DATABASE_URL: 'file:./test.db' };
    expect(parseConfig(env).manualSessionGraceHours).to.equal(24);
    expect(
      parseConfig({ ...env, XENON_MANUAL_SESSION_GRACE_HOURS: '' }).manualSessionGraceHours,
    ).to.equal(24);
    for (const ok of [0, 1, 168]) {
      expect(
        parseConfig({ ...env, XENON_MANUAL_SESSION_GRACE_HOURS: String(ok) })
          .manualSessionGraceHours,
      ).to.equal(ok);
    }
    for (const bad of ['-1', '169', '1.5', 'a day']) {
      expect(() => parseConfig({ ...env, XENON_MANUAL_SESSION_GRACE_HOURS: bad }), bad).to.throw(
        'XENON_MANUAL_SESSION_GRACE_HOURS',
      );
    }
  });

  it('should throw if DATABASE_URL is missing', () => {
    const env = { XENON_PORT: '4723', XENON_DB_PROVIDER: 'sqlite' };
    expect(() => parseConfig(env as any)).to.throw('DATABASE_URL');
  });
});
