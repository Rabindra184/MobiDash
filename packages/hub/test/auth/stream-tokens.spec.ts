import { expect } from 'chai';
import { PrincipalResolver, type StreamTokenMinters } from '../../src/auth/PrincipalResolver';
import { BOOTSTRAP_PRINCIPAL, can, type Principal } from '../../src/auth/principal';
import {
  OWN_TOKEN_TTL_MS,
  StreamTokens,
  parseStreamTokenSecrets,
  type MintedVia,
  type StreamTarget,
} from '../../src/auth/StreamTokens';

const SECRET = 'a'.repeat(32);
const OTHER_SECRET = 'b'.repeat(32);

const engineer = (extra: Partial<Principal> = {}): Principal => ({
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
  keyId: 'key1',
  ...extra,
});

const screen = { target: 'screen' as const, deviceId: 'dev1', udid: 'pixel', use: 'own' as const };
const onScreen = { target: 'screen' as const, id: 'pixel' };

describe('StreamTokens', () => {
  let now = 1_000_000;
  const clock = () => now;
  beforeEach(() => {
    now = 1_000_000;
  });

  it('round-trips a token for its own target', () => {
    const t = new StreamTokens([SECRET], clock);
    const { token } = t.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    expect(token).to.match(/^xst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const claims = t.verify(token, onScreen)!;
    expect(claims).to.include({ org: 'org_a', via: 'k:key1', tgt: 'screen', dev: 'dev1' });
    expect(claims.exp - claims.iat).to.equal(60_000);
  });

  it('refuses an expired token unless told to ignore expiry', () => {
    const t = new StreamTokens([SECRET], clock);
    const { token } = t.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    now += 60_000;
    expect(t.verify(token, onScreen)).to.equal(null);
    expect(t.verify(token, onScreen, { ignoreExpiry: true })).to.not.equal(null);
  });

  it('refuses a wrong signature, a tampered payload and another key', () => {
    const t = new StreamTokens([SECRET], clock);
    const { token } = t.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    const [prefix, payload, sig] = token.split('.');
    const flipped = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
    expect(t.verify(`${prefix}.${payload}.${flipped}`, onScreen)).to.equal(null);
    // Another organisation written into the payload, the old signature kept.
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, org: 'org_b' })).toString('base64url');
    expect(t.verify(`${prefix}.${forged}.${sig}`, onScreen)).to.equal(null);
    expect(new StreamTokens([OTHER_SECRET], clock).verify(token, onScreen)).to.equal(null);
    for (const junk of ['', 'xst1.', 'xst1..', 'xk_abc', `xst1.${payload}`, 'x'.repeat(5000)]) {
      expect(t.verify(junk, onScreen), junk.slice(0, 20)).to.equal(null);
    }
  });

  it('is valid only on the path it names', () => {
    const t = new StreamTokens([SECRET], clock);
    const { token } = t.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    expect(t.verify(token, { target: 'screen', id: 'other' })).to.equal(null);
    expect(t.verify(token, { target: 'control', id: 'pixel' })).to.equal(null);
    expect(t.verify(token, { target: 'video', id: 'pixel' })).to.equal(null);
  });

  it('rotates: the first secret signs, every listed secret verifies', () => {
    const old = new StreamTokens([OTHER_SECRET], clock);
    const { token } = old.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    const rotated = new StreamTokens([SECRET, OTHER_SECRET], clock);
    expect(rotated.verify(token, onScreen)).to.not.equal(null);
    const fresh = rotated.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000).token;
    expect(new StreamTokens([SECRET], clock).verify(fresh, onScreen)).to.not.equal(null);
    // Dropping a secret ends every token it signed.
    expect(new StreamTokens([SECRET], clock).verify(token, onScreen)).to.equal(null);
  });

  it('makes a random secret when none is configured', () => {
    const a = new StreamTokens(null, clock);
    const b = new StreamTokens(null, clock);
    expect(a.ephemeral).to.equal(true);
    const { token } = a.mint(engineer(), { kind: 'key', keyId: 'key1' }, screen, 60_000);
    expect(b.verify(token, onScreen)).to.equal(null);
  });

  it('parses XENON_STREAM_TOKEN_SECRET and refuses a short secret', () => {
    expect(parseStreamTokenSecrets(undefined)).to.equal(null);
    expect(parseStreamTokenSecrets('  ')).to.equal(null);
    expect(parseStreamTokenSecrets(`${SECRET}, ${OTHER_SECRET}`)).to.deep.equal([
      SECRET,
      OTHER_SECRET,
    ]);
    expect(() => parseStreamTokenSecrets(`${SECRET},short`)).to.throw(/at least 32/);
    try {
      parseStreamTokenSecrets('shortsecret');
    } catch (err) {
      expect((err as Error).message).to.not.include('shortsecret');
    }
  });
});

describe('PrincipalResolver with stream tokens', () => {
  const tokens = new StreamTokens([SECRET]);
  let keyPrincipal: Principal | null;
  let sessionPrincipal: Principal | null;
  let userPrincipal: Principal | null;
  const minters: StreamTokenMinters = {
    keyById: async (id) => (id === 'key1' ? keyPrincipal : null),
    sessionById: async (id) => (id === 'sess1' ? sessionPrincipal : null),
    user: async (id) => (id === 'u1' ? userPrincipal : null),
  };
  const resolver = (opts: { bootstrapKey?: string | null; devMode?: boolean } = {}) =>
    new PrincipalResolver({
      bootstrapKey: opts.bootstrapKey ?? null,
      devMode: opts.devMode ?? false,
      streamTokens: tokens,
      minters,
    });
  const cred = (token: string, target: StreamTarget = onScreen) =>
    ({ kind: 'stream_token', token, target }) as const;
  const mint = (via: MintedVia, p: Principal = engineer(), grant: any = screen, ttl = 60_000) =>
    tokens.mint(p, via, grant, ttl).token;

  beforeEach(() => {
    keyPrincipal = engineer();
    sessionPrincipal = engineer({ via: 'cookie', keyId: undefined, sessionId: 'sess1' });
    userPrincipal = engineer({ via: 'cookie', keyId: undefined });
  });

  it('resolves to a view-only principal for its one target', async () => {
    const p = (await resolver().resolve(cred(mint({ kind: 'key', keyId: 'key1' }))))!;
    expect(p).to.include({ orgId: 'org_a', via: 'stream_token', keyId: 'key1' });
    expect(p.scopes).to.deep.equal(['streams:view']);
    expect(p.stream).to.include({ target: 'screen', deviceId: 'dev1', use: 'own' });
    expect(can(p, 'streams:view')).to.equal(true);
    for (const perm of [
      'devices:control',
      'sessions:create',
      'devices:maintain',
      'streams:share',
      'keys:manage_own',
      'legacy:access',
    ] as const) {
      expect(can(p, perm), perm).to.equal(false);
    }
  });

  it('stops resolving when the key it was minted with is revoked', async () => {
    const token = mint({ kind: 'key', keyId: 'key1' });
    expect(await resolver().resolve(cred(token))).to.not.equal(null);
    expect(await resolver().resolve(cred(token), { admitted: true })).to.not.equal(null);
    keyPrincipal = null;
    expect(await resolver().resolve(cred(token), { admitted: true })).to.equal(null);
    // Unused, it is refused too.
    expect(await resolver().resolve(cred(mint({ kind: 'key', keyId: 'key1' })))).to.equal(null);
  });

  it('an own token opens once; re-checks of what it opened are not uses; a share link reopens', async () => {
    const token = mint({ kind: 'key', keyId: 'key1' });
    expect(await resolver().resolve(cred(token))).to.not.equal(null);
    expect(await resolver().resolve(cred(token))).to.equal(null);
    expect(await resolver().resolve(cred(token), { admitted: true })).to.not.equal(null);
    // A refused attempt (the minter could not be resolved) does not spend it.
    const kept = mint({ kind: 'key', keyId: 'key1' });
    keyPrincipal = null;
    expect(await resolver().resolve(cred(kept))).to.equal(null);
    keyPrincipal = engineer();
    expect(await resolver().resolve(cred(kept))).to.not.equal(null);
    const link = mint({ kind: 'user' }, engineer({ via: 'cookie' }), { ...screen, use: 'share' });
    expect(await resolver().resolve(cred(link))).to.not.equal(null);
    expect(await resolver().resolve(cred(link))).to.not.equal(null);
  });

  it('stops resolving when the minting session ends, or the minter changes organisation or actor', async () => {
    const token = mint({ kind: 'session', sessionId: 'sess1' });
    expect(await resolver().resolve(cred(token))).to.include({ sessionId: 'sess1' });
    const recheck = () => resolver().resolve(cred(token), { admitted: true });
    expect(await recheck()).to.not.equal(null);
    sessionPrincipal = engineer({ orgId: 'org_b', via: 'cookie', sessionId: 'sess1' });
    expect(await recheck()).to.equal(null);
    sessionPrincipal = engineer({ actor: { type: 'user', id: 'u2' }, via: 'cookie' });
    expect(await recheck()).to.equal(null);
    sessionPrincipal = null;
    expect(await recheck()).to.equal(null);
  });

  it('stops resolving when the minter loses streams:view (a narrowed key)', async () => {
    const token = mint({ kind: 'key', keyId: 'key1' });
    keyPrincipal = engineer({ scopes: ['devices:read'] });
    expect(await resolver().resolve(cred(token))).to.equal(null);
  });

  it('an own token opens only within its lifetime, then lives while admitted', async () => {
    const token = mint({ kind: 'key', keyId: 'key1' }, engineer(), screen, -1);
    expect(await resolver().resolve(cred(token))).to.equal(null);
    expect(await resolver().resolve(cred(token), { admitted: true })).to.not.equal(null);
  });

  it('a share link expires while admitted too, and needs streams:share', async () => {
    const share = { ...screen, use: 'share' };
    const live = mint({ kind: 'user' }, engineer({ via: 'cookie' }), share, 60_000);
    expect(await resolver().resolve(cred(live))).to.include({ via: 'stream_token' });
    const expired = mint({ kind: 'user' }, engineer({ via: 'cookie' }), share, -1);
    expect(await resolver().resolve(cred(expired), { admitted: true })).to.equal(null);
    userPrincipal = engineer({ via: 'cookie', role: 'viewer' });
    expect(await resolver().resolve(cred(live))).to.equal(null);
  });

  it('a bootstrap token needs the bootstrap key; an open-mode token needs open mode', async () => {
    const boot = mint({ kind: 'bootstrap' }, BOOTSTRAP_PRINCIPAL);
    expect(await resolver({ bootstrapKey: 'k' }).resolve(cred(boot))).to.include({
      orgId: BOOTSTRAP_PRINCIPAL.orgId,
    });
    const admitted = { admitted: true };
    expect(await resolver({ bootstrapKey: 'k' }).resolve(cred(boot), admitted)).to.not.equal(null);
    expect(await resolver({ bootstrapKey: null }).resolve(cred(boot), admitted)).to.equal(null);
    const open = mint({ kind: 'open' }, BOOTSTRAP_PRINCIPAL);
    expect(await resolver({ devMode: true }).resolve(cred(open), admitted)).to.not.equal(null);
    expect(await resolver({ devMode: false }).resolve(cred(open), admitted)).to.equal(null);
    const closing = resolver({ devMode: true });
    closing.closeOpenMode();
    expect(await closing.resolve(cred(open), admitted)).to.equal(null);
  });

  it('legacy targets carry legacy:access only from a minter that holds it', async () => {
    const control = { target: 'control', udid: 'pixel', use: 'own' };
    const onControl = { target: 'control' as const, id: 'pixel' };
    const byAdmin = mint({ kind: 'bootstrap' }, BOOTSTRAP_PRINCIPAL, control);
    const p = (await resolver({ bootstrapKey: 'k' }).resolve(cred(byAdmin, onControl)))!;
    expect(p.scopes).to.deep.equal(['streams:view', 'legacy:access']);
    expect(can(p, 'legacy:access')).to.equal(true);
    expect(can(p, 'devices:control')).to.equal(false);
    // An engineer's token for a legacy target never resolves.
    const byEngineer = mint({ kind: 'key', keyId: 'key1' }, engineer(), control);
    expect(await resolver().resolve(cred(byEngineer, onControl))).to.equal(null);
  });

  it('own tokens last a minute', () => {
    expect(OWN_TOKEN_TTL_MS).to.equal(60_000);
  });
});
