import { expect } from 'chai';
import { mapRole } from '../../src/sso/roles';

const MAP = {
  'Xenon.Admin': 'org_admin',
  'Xenon.Engineer': 'engineer',
  'Xenon.Viewer': 'viewer',
} as const;

describe('mapRole', () => {
  it('highest role wins', () => {
    expect(mapRole(['Xenon.Viewer', 'Xenon.Admin', 'Xenon.Engineer'], { ...MAP })).to.equal(
      'org_admin',
    );
    expect(mapRole(['Xenon.Viewer', 'Xenon.Engineer'], { ...MAP })).to.equal('engineer');
  });

  it('unknown roles are ignored', () => {
    expect(mapRole(['Other.Role', 'Xenon.Viewer'], { ...MAP })).to.equal('viewer');
  });

  it('no roles gives null', () => {
    expect(mapRole([], { ...MAP })).to.equal(null);
    expect(mapRole(['Other.Role'], { ...MAP })).to.equal(null);
  });

  it('never returns platform_admin', () => {
    const hostile = { 'Xenon.Admin': 'platform_admin' } as never;
    expect(mapRole(['Xenon.Admin', 'platform_admin'], hostile)).to.equal(null);
  });
});
