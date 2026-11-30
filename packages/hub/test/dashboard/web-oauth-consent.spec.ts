/**
 * The dashboard's agent consent route (docs/adr/0045): `#/oauth/consent/<id>` and the id kept per
 * tab across a Microsoft sign-in, whose callback lands on `/xenon/` without the hash.
 */
import { expect } from 'chai';
import {
  parseConsentRoute,
  pendingConsent,
  rememberConsent,
  type ConsentStore,
} from '../../web/src/auth';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

function memoryStore(): ConsentStore & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
  };
}

describe('dashboard agent consent route (web/src/auth)', () => {
  it('reads a consent request id from its route, and nothing else', () => {
    expect(parseConsentRoute(`#/oauth/consent/${ID}`)).to.equal(ID);
    expect(parseConsentRoute(`#/oauth/consent/${ID}/`)).to.equal(ID);
    for (const other of [
      '',
      '#/',
      '#/oauth/consent/',
      '#/oauth/consent/not-an-id',
      `#/oauth/consent/${ID}/extra`,
      `#/oauth/consent/${ID}?code=x`,
      `#/watch/${ID}`,
    ]) {
      expect(parseConsentRoute(other), other).to.equal(null);
    }
  });

  it('keeps the id for a page that opens with no route, then forgets it', () => {
    const tab = memoryStore();
    rememberConsent(tab, ID);
    expect(pendingConsent(tab, '')).to.equal(ID);
    expect(pendingConsent(tab, '#/')).to.equal(ID);
    // Another route wins: the person went somewhere on purpose.
    expect(pendingConsent(tab, '#/devices')).to.equal(null);
    rememberConsent(tab, null);
    expect(pendingConsent(tab, '')).to.equal(null);
  });

  it('ignores a stored value that is not a request id, and storage that is off', () => {
    const tab = memoryStore();
    tab.setItem('xenon.oauthConsent', '../../evil');
    expect(pendingConsent(tab, '')).to.equal(null);
    expect(pendingConsent(null, '')).to.equal(null);
    const broken: ConsentStore = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => rememberConsent(broken, ID)).to.not.throw();
    expect(pendingConsent(broken, '')).to.equal(null);
  });
});
