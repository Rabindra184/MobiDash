import { expect } from 'chai';
import { checkAuthStartup } from '../../src/auth/startup';

describe('checkAuthStartup', () => {
  it('refuses to start in production without XENON_API_KEY', () => {
    const r = checkAuthStartup({ apiKey: null, devMode: false });
    expect(r.refuse).to.match(/XENON_API_KEY/);
  });

  it('warns in dev mode without a key that everyone is the default-org admin', () => {
    const r = checkAuthStartup({ apiKey: null, devMode: true });
    expect(r.refuse).to.equal(undefined);
    expect(r.warn).to.match(/admin/);
  });

  it('says nothing when a key is set', () => {
    expect(checkAuthStartup({ apiKey: 'k', devMode: false })).to.deep.equal({});
    expect(checkAuthStartup({ apiKey: 'k', devMode: true })).to.deep.equal({});
  });
});
