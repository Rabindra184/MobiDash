/**
 * WebDriver tokens (ADR-0030): the credential in the `remoteServerUrl` that `/xenon/mcp`'s
 * `xenon_session_capabilities` answers. Good on `/wd/hub` only, as the minter's actor, limited to
 * sessions, and refused once what minted it no longer resolves.
 */
import { expect } from 'chai';
import type * as http from 'http';
import { extractCredential } from '../../src/auth/credentials';
import { PrincipalResolver, type StreamTokenMinters } from '../../src/auth/PrincipalResolver';
import { can, type Principal } from '../../src/auth/principal';
import { StreamTokens, WEBDRIVER_TOKEN_PREFIX } from '../../src/auth/StreamTokens';

const SECRET = 'w'.repeat(32);

const engineer = (extra: Partial<Principal> = {}): Principal => ({
  orgId: 'org_a',
  actor: { type: 'service_account', id: 'sa1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
  keyId: 'key1',
  ...extra,
});

const basic = (token: string) =>
  `Basic ${Buffer.from(`xenon-session:${token}`).toString('base64')}`;
const req = (url: string, authorization: string): http.IncomingMessage =>
  ({ method: 'GET', url, headers: { authorization } }) as any;

describe('WebDriver tokens', () => {
  let now = 5_000_000;
  const clock = () => now;
  let keyHolder: Principal | null;
  const minters: StreamTokenMinters = {
    keyById: async (id) => (id === 'key1' ? keyHolder : null),
    sessionById: async () => null,
    user: async () => null,
  };
  let tokens: StreamTokens;
  let resolver: PrincipalResolver;

  beforeEach(() => {
    now = 5_000_000;
    keyHolder = engineer();
    tokens = new StreamTokens([SECRET], clock);
    resolver = new PrincipalResolver({
      bootstrapKey: null,
      devMode: false,
      streamTokens: tokens,
      minters,
    });
  });

  const mint = (ttl = 60_000) =>
    tokens.mintWebDriver(engineer(), { kind: 'key', keyId: 'key1' }, ttl);

  it('round-trips, and is no stream token', () => {
    const { token, claims } = mint();
    expect(token.startsWith(WEBDRIVER_TOKEN_PREFIX)).to.equal(true);
    expect(tokens.verifyWebDriver(token)).to.deep.equal(claims);
    expect(tokens.verify(token, { target: 'screen', id: 'pixel' })).to.equal(null);
    const stream = tokens.mint(
      engineer(),
      { kind: 'key', keyId: 'key1' },
      { target: 'screen', deviceId: 'd', udid: 'pixel', use: 'own' },
      60_000,
    );
    expect(tokens.verifyWebDriver(stream.token)).to.equal(null);
  });

  it('refuses an expired, tampered or foreign token', () => {
    const { token } = mint();
    const [prefix, payload, sig] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, org: 'org_b' })).toString('base64url');
    expect(tokens.verifyWebDriver(`${prefix}.${forged}.${sig}`)).to.equal(null);
    expect(new StreamTokens(['x'.repeat(32)], clock).verifyWebDriver(token)).to.equal(null);
    now += 60_000;
    expect(tokens.verifyWebDriver(token)).to.equal(null);
  });

  it('is a credential on /wd/hub only', () => {
    const { token } = mint();
    expect(extractCredential(req('/wd/hub/session', basic(token)))).to.deep.equal({
      kind: 'webdriver_token',
      token,
    });
    expect(extractCredential(req('/wd/hub', `Bearer ${token}`))!.kind).to.equal('webdriver_token');
    for (const url of ['/xenon/api/v1/devices', '/xenon/mcp', '/wd/hubx', '/wd/hub-evil/x']) {
      expect(extractCredential(req(url, basic(token)))!.kind, url).to.equal('invalid');
    }
  });

  it("resolves to its minter's actor, able only to start and drive sessions", async () => {
    const { token } = mint();
    const p = (await resolver.resolve({ kind: 'webdriver_token', token }))!;
    expect(p).to.include({ orgId: 'org_a', via: 'webdriver_token', keyId: 'key1' });
    expect(p.actor).to.deep.equal({ type: 'service_account', id: 'sa1' });
    expect(can(p, 'sessions:create')).to.equal(true);
    expect(can(p, 'devices:control')).to.equal(true);
    for (const perm of [
      'reservations:own',
      'streams:view',
      'keys:manage_own',
      'apps:manage',
    ] as const) {
      expect(can(p, perm), perm).to.equal(false);
    }
  });

  it('reads library builds when its minter may, so a session can name xenon:// (ADR-0060)', async () => {
    const { token } = mint();
    const p = (await resolver.resolve({ kind: 'webdriver_token', token }))!;
    expect(can(p, 'artifacts:read')).to.equal(true);

    // Never more than the minter holds: a key without it mints a token without it.
    keyHolder = engineer({ scopes: ['sessions:create', 'devices:control'] });
    const narrow = (await resolver.resolve({ kind: 'webdriver_token', token }))!;
    expect(can(narrow, 'artifacts:read')).to.equal(false);
    expect(can(narrow, 'sessions:create')).to.equal(true);
    keyHolder = engineer();
  });

  it("keeps the minting key's team limit (ADR-0038)", async () => {
    keyHolder = engineer({ teamId: 'team-1' });
    const { token } = mint();
    const p = (await resolver.resolve({ kind: 'webdriver_token', token }))!;
    expect(p.teamId).to.equal('team-1');
    keyHolder = engineer();
    expect((await resolver.resolve({ kind: 'webdriver_token', token }))!.teamId).to.equal(
      undefined,
    );
  });

  it('is refused at once when its key is revoked, moved or loses the right to start sessions', async () => {
    const { token } = mint();
    const resolve = () => resolver.resolve({ kind: 'webdriver_token', token });
    keyHolder = null;
    expect(await resolve()).to.equal(null);
    keyHolder = engineer({ orgId: 'org_b' });
    expect(await resolve()).to.equal(null);
    keyHolder = engineer({ actor: { type: 'service_account', id: 'sa2' } });
    expect(await resolve()).to.equal(null);
    keyHolder = engineer({ role: 'viewer' });
    expect(await resolve()).to.equal(null);
    keyHolder = engineer();
    expect(await resolve()).to.not.equal(null);
  });
});
