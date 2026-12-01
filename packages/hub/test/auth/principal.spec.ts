import { expect } from 'chai';
import {
  BOOTSTRAP_PRINCIPAL,
  DEFAULT_ORG_ID,
  can,
  type Permission,
  type Principal,
  type Role,
} from '../../src/auth/principal';

function asRole(role: Role, extra: Partial<Principal> = {}): Principal {
  return {
    orgId: 'org_a',
    actor: { type: 'user', id: 'u1' },
    role,
    platformAdmin: false,
    scopes: 'all',
    via: 'cookie',
    ...extra,
  };
}

// Rows of the spec's permission table: [permission, viewer, engineer, org_admin, platform admin].
const TABLE: Array<[Permission, boolean, boolean, boolean, boolean]> = [
  ['devices:read', true, true, true, true],
  ['streams:view', true, true, true, true],
  ['artifacts:read', true, true, true, true],
  ['streams:share', false, true, true, true],
  ['apps:manage', false, true, true, true],
  ['network_tunnels:use', false, true, true, true],
  ['sessions:create', false, true, true, true],
  ['devices:control', false, true, true, true],
  ['reservations:own', false, true, true, true],
  ['devices:maintain', false, false, true, true],
  ['keys:manage_own', false, true, true, true],
  ['keys:manage', false, false, true, true],
  ['members:manage', false, false, true, true],
  ['audit:read', false, false, true, true],
  ['nodes:enroll', false, false, true, true],
  ['webhooks:manage', false, false, true, true],
  ['healing:manage', false, false, true, true],
  ['retention:manage', false, false, true, true],
  ['nodes:manage', false, false, false, true],
  ['orgs:manage', false, false, false, true],
  ['legacy:access', false, false, false, true],
];

describe('can()', () => {
  for (const [perm, viewer, engineer, orgAdmin, platform] of TABLE) {
    it(`${perm}: viewer=${viewer} engineer=${engineer} org_admin=${orgAdmin} platform=${platform}`, () => {
      expect(can(asRole('viewer'), perm)).to.equal(viewer);
      expect(can(asRole('engineer'), perm)).to.equal(engineer);
      expect(can(asRole('org_admin'), perm)).to.equal(orgAdmin);
      expect(can(asRole('viewer', { platformAdmin: true }), perm)).to.equal(platform);
    });
  }

  it('a key scoped to devices:read on an org_admin cannot create sessions', () => {
    const p = asRole('org_admin', { scopes: ['devices:read'], via: 'key' });
    expect(can(p, 'devices:read')).to.equal(true);
    expect(can(p, 'sessions:create')).to.equal(false);
  });

  it('scopes cannot widen the role', () => {
    const p = asRole('viewer', { scopes: ['devices:control'], via: 'key' });
    expect(can(p, 'devices:control')).to.equal(false);
  });

  it('scopes also narrow platform admin grants', () => {
    const p = asRole('org_admin', { platformAdmin: true, scopes: ['devices:read'] });
    expect(can(p, 'nodes:manage')).to.equal(false);
  });

  it('the bootstrap principal can do everything in the default org', () => {
    expect(DEFAULT_ORG_ID).to.equal('org_default');
    expect(BOOTSTRAP_PRINCIPAL).to.deep.include({
      orgId: 'org_default',
      role: 'org_admin',
      platformAdmin: true,
      scopes: 'all',
      via: 'bootstrap',
    });
    expect(BOOTSTRAP_PRINCIPAL.actor).to.deep.equal({ type: 'bootstrap', id: 'bootstrap' });
    for (const [perm] of TABLE) expect(can(BOOTSTRAP_PRINCIPAL, perm)).to.equal(true);
  });
});
