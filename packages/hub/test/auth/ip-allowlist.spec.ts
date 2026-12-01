import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import {
  IpAllowlistPolicy,
  addressForUpgrade,
  matcherOf,
  normalizeAddress,
  parseAllowlist,
  parseCidr,
} from '../../src/auth/ipAllowlist';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import type { Principal } from '../../src/auth/principal';

describe('IP allowlists (ADR-0053)', () => {
  it('normalises addresses: mapped IPv4, zones, case; nothing that is not an IP', () => {
    expect(normalizeAddress('::ffff:10.1.2.3')).to.equal('10.1.2.3');
    expect(normalizeAddress('FE80::1%en0')).to.equal('fe80::1');
    expect(normalizeAddress(' 192.168.0.9 ')).to.equal('192.168.0.9');
    expect(normalizeAddress('not-an-ip')).to.equal('');
    expect(normalizeAddress(undefined)).to.equal('');
  });

  it('parses CIDRs and bare addresses, refusing host bits and bad prefixes', () => {
    expect(parseCidr('10.0.0.0/8').cidr).to.equal('10.0.0.0/8');
    expect(parseCidr('203.0.113.7').cidr).to.equal('203.0.113.7/32');
    expect(parseCidr('2001:DB8::/32').cidr).to.equal('2001:db8::/32');
    expect(parseCidr('::1').cidr).to.equal('::1/128');
    for (const bad of [
      '10.0.0.1/8',
      '10.0.0.0/33',
      '2001:db8::1/32',
      'example.com',
      '',
      '1.2.3.4/x',
      '1.2.3.4/8/9',
    ]) {
      expect(() => parseCidr(bad), bad).to.throw();
    }
  });

  it('validates a list: deduplicated, labels trimmed, at most 100', () => {
    expect(
      parseAllowlist(['10.0.0.0/8', { cidr: '10.0.0.0/8' }, { cidr: '::1', label: ' lab ' }]),
    ).to.deep.equal([{ cidr: '10.0.0.0/8' }, { cidr: '::1/128', label: 'lab' }]);
    expect(() => parseAllowlist('10.0.0.0/8')).to.throw();
    expect(() =>
      parseAllowlist(Array.from({ length: 101 }, (_, i) => `10.0.${i}.0/24`)),
    ).to.throw();
  });

  it('matches IPv4 and IPv6 subnets, and IPv4 seen through a dual-stack socket', () => {
    const match = matcherOf([{ cidr: '10.0.0.0/8' }, { cidr: '2001:db8::/32' }]);
    expect(match('10.200.1.1')).to.equal(true);
    expect(match('::ffff:10.200.1.1')).to.equal(true);
    expect(match('11.0.0.1')).to.equal(false);
    expect(match('2001:db8:1::5')).to.equal(true);
    expect(match('2001:db9::5')).to.equal(false);
    expect(match(undefined)).to.equal(false);
    expect(match('')).to.equal(false);
  });

  it("works out an upgrade's address exactly as Express's one-hop trust proxy does", async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.get('/', (req, res) => {
      res.json({ express: normalizeAddress(req.ip), ours: addressForUpgrade(req, true) });
    });
    for (const xff of [
      undefined,
      '198.51.100.4',
      '1.1.1.1, 198.51.100.4',
      'spoofed, 2.2.2.2,203.0.113.9',
    ]) {
      const r = request(app).get('/');
      const res = await (xff ? r.set('X-Forwarded-For', xff) : r).expect(200);
      expect(res.body.ours, String(xff)).to.equal(res.body.express);
    }
    // Without trust, the forwarded header is never believed.
    const off = express();
    off.get('/', (req, res) => res.json({ ours: addressForUpgrade(req, false) }));
    const res = await request(off).get('/').set('X-Forwarded-For', '203.0.113.9').expect(200);
    expect(res.body.ours).to.match(/^(127\.0\.0\.1|::1)$/);
  });

  it('caches a list briefly and forgets it on invalidate', async () => {
    let reads = 0;
    let row: any = { ipAllowlistEnabled: true, ipAllowlist: [{ cidr: '10.0.0.0/8' }] };
    const db = {
      orgSecuritySettings: {
        findUnique: async () => {
          reads++;
          return row;
        },
      },
    };
    let now = 0;
    const policy = new IpAllowlistPolicy(db, { ttlMs: 1000, now: () => now });
    expect(await policy.allows('o', '10.1.1.1')).to.equal(true);
    expect(await policy.allows('o', '8.8.8.8')).to.equal(false);
    expect(await policy.allows('o', undefined)).to.equal(false);
    expect(reads).to.equal(1);
    row = { ipAllowlistEnabled: false, ipAllowlist: [] };
    expect(await policy.allows('o', '8.8.8.8')).to.equal(false);
    policy.invalidate('o');
    expect(await policy.allows('o', '8.8.8.8')).to.equal(true);
    row = null;
    now = 5000;
    expect(await policy.allows('o', undefined)).to.equal(true);
  });

  describe('in the resolver', () => {
    const principal: Principal = {
      orgId: 'acme',
      actor: { type: 'user', id: 'u1' },
      role: 'engineer',
      platformAdmin: false,
      scopes: 'all',
      via: 'key',
    };
    const policy = {
      allows: async (orgId: string, address: string | undefined) =>
        orgId !== 'acme' || address === '10.0.0.5',
      invalidate: () => undefined,
    };
    const resolver = new PrincipalResolver({
      bootstrapKey: 'boot',
      devMode: false,
      keys: { verify: async (k: string) => (k === 'xk_good' ? principal : null) },
      ipPolicy: policy,
    });

    it("refuses a principal from an address its organisation's list does not hold, as a refusal", async () => {
      const ok = await resolver.resolveOutcome({
        kind: 'key',
        key: 'xk_good',
        source: 'header',
        address: '10.0.0.5',
      });
      expect(ok.principal?.actor.id).to.equal('u1');
      const no = await resolver.resolveOutcome({
        kind: 'key',
        key: 'xk_good',
        source: 'header',
        address: '8.8.8.8',
      });
      expect(no).to.deep.include({ principal: null, denied: 'ip_not_allowed', orgId: 'acme' });
      // Who it would have been, for signing out only.
      expect((no as any).refused.actor.id).to.equal('u1');
      expect(
        await resolver.resolve({
          kind: 'key',
          key: 'xk_good',
          source: 'header',
          address: '8.8.8.8',
        }),
      ).to.equal(null);
    });

    it('refuses a credential that carries no address (a forgotten call site fails closed)', async () => {
      const r = await resolver.resolveOutcome({ kind: 'key', key: 'xk_good', source: 'header' });
      expect(r.denied).to.equal('ip_not_allowed');
    });

    it('never refuses the bootstrap key, and a bad key is still plain 401', async () => {
      const boot = await resolver.resolveOutcome({
        kind: 'key',
        key: 'boot',
        source: 'header',
        address: '8.8.8.8',
      });
      expect(boot.principal?.via).to.equal('bootstrap');
      const bad = await resolver.resolveOutcome({
        kind: 'key',
        key: 'xk_bad',
        source: 'header',
        address: '8.8.8.8',
      });
      expect(bad).to.deep.equal({ principal: null });
    });
  });
});
