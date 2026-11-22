import { expect } from 'chai';
import { BOOTSTRAP_PRINCIPAL, type Principal, type Role } from '../../src/auth/principal';
import { actsOnOthersSessions, mayActOnSession } from '../../src/auth/sessionOwnership';

const as = (role: Role, id = 'u1', platformAdmin = false): Principal => ({
  orgId: 'org_a',
  actor: { type: 'user', id },
  role,
  platformAdmin,
  scopes: 'all',
  via: 'key',
});
const madeBy = (type: string, id: string) => ({ createdByType: type, createdById: id });

describe('session ownership', () => {
  it('lets only org admins, platform admins and the bootstrap principal act on others', () => {
    expect(actsOnOthersSessions(as('org_admin'))).to.equal(true);
    expect(actsOnOthersSessions(as('engineer', 'u1', true))).to.equal(true);
    expect(actsOnOthersSessions(BOOTSTRAP_PRINCIPAL)).to.equal(true);
    expect(actsOnOthersSessions(as('engineer'))).to.equal(false);
    expect(actsOnOthersSessions(as('viewer'))).to.equal(false);
  });

  it('needs devices:maintain within the key scopes: a narrowed admin key is own-sessions only', () => {
    const narrowed = (p: Principal): Principal => ({
      ...p,
      scopes: ['sessions:create', 'devices:read', 'streams:view'],
    });
    expect(actsOnOthersSessions(narrowed(as('org_admin')))).to.equal(false);
    expect(actsOnOthersSessions(narrowed(as('engineer', 'u1', true)))).to.equal(false);
    expect(mayActOnSession(narrowed(as('org_admin')), madeBy('user', 'u2'))).to.equal(false);
    expect(mayActOnSession(narrowed(as('org_admin')), madeBy('user', 'u1'))).to.equal(true);
    expect(
      actsOnOthersSessions({ ...as('org_admin'), scopes: ['sessions:create', 'devices:maintain'] }),
    ).to.equal(true);
  });

  it('binds everyone else to the creator: same actor type and id', () => {
    const eng = as('engineer');
    expect(mayActOnSession(eng, madeBy('user', 'u1'))).to.equal(true);
    expect(mayActOnSession(eng, madeBy('user', 'u2'))).to.equal(false);
    expect(mayActOnSession(eng, madeBy('service_account', 'u1'))).to.equal(false);
    expect(mayActOnSession(eng, { createdByType: null, createdById: null })).to.equal(false);
    expect(mayActOnSession(eng, null)).to.equal(false);
    expect(mayActOnSession(as('org_admin'), madeBy('user', 'u2'))).to.equal(true);
  });
});
