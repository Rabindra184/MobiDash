import { expect } from 'chai';
import { checkAuthStartup } from '../../src/auth/startup';

describe('checkAuthStartup', () => {
  it('refuses to start in production without XENON_API_KEY or an admin key', async () => {
    const r = await checkAuthStartup({ apiKey: null, devMode: false });
    expect(r.refuse).to.match(/XENON_API_KEY/);
    const none = await checkAuthStartup({ apiKey: null, devMode: false }, async () => false);
    expect(none.refuse).to.match(/admin key/);
  });

  it('starts in production without XENON_API_KEY when a usable admin key exists', async () => {
    expect(
      await checkAuthStartup({ apiKey: null, devMode: false }, async () => true),
    ).to.deep.equal({});
  });

  it('refuses, naming the cause, when the admin key lookup fails', async () => {
    const r = await checkAuthStartup({ apiKey: null, devMode: false }, async () => {
      throw new Error('db down');
    });
    expect(r.refuse).to.match(/db down/);
  });

  it('does not look for an admin key when XENON_API_KEY is set', async () => {
    const lookup = async () => {
      throw new Error('should not be called');
    };
    expect(await checkAuthStartup({ apiKey: 'k', devMode: false }, lookup)).to.deep.equal({});
  });

  it('warns in dev mode without a key that everyone is the default-org admin', async () => {
    const r = await checkAuthStartup({ apiKey: null, devMode: true });
    expect(r.refuse).to.equal(undefined);
    expect(r.warn).to.match(/admin/);
  });

  it('says nothing when a key is set', async () => {
    expect(await checkAuthStartup({ apiKey: 'k', devMode: false })).to.deep.equal({});
    expect(await checkAuthStartup({ apiKey: 'k', devMode: true })).to.deep.equal({});
  });
});
