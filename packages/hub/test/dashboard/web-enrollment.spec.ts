import { expect } from 'chai';
import {
  DEFAULT_EXPIRY_MINUTES,
  EXPIRY_CHOICES,
  createTokenBody,
  installCommands,
  isSpent,
  tokenState,
} from '../../web/src/enrollmentModel';

describe('dashboard enrollment tokens (web/src/enrollmentModel)', () => {
  it('offers only lifetimes the Hub accepts, the default among them', () => {
    for (const c of EXPIRY_CHOICES) {
      expect(c.minutes).to.be.within(1, 7 * 24 * 60);
      expect(Number.isInteger(c.minutes)).to.equal(true);
    }
    expect(EXPIRY_CHOICES.map((c) => c.minutes)).to.include(DEFAULT_EXPIRY_MINUTES);
  });

  it('leaves an empty name to the Hub and trims a given one', () => {
    expect(createTokenBody('   ', 60)).to.deep.equal({ expiresInMinutes: 60 });
    expect(createTokenBody(' lab-mac-3 ', 15)).to.deep.equal({
      name: 'lab-mac-3',
      expiresInMinutes: 15,
    });
  });

  it('names every state in words and shows an unknown one as it came', () => {
    expect(tokenState('active')).to.deep.equal({ tone: 'ok', label: 'Active' });
    for (const s of ['used', 'expired', 'revoked']) expect(tokenState(s).tone).to.equal('off');
    expect(tokenState('suspended')).to.deep.equal({ tone: 'off', label: 'suspended' });
    expect(isSpent({ state: 'active' })).to.equal(false);
    expect(isSpent({ state: 'used' })).to.equal(true);
  });

  describe('installCommands', () => {
    const c = installCommands('https://hub.lab:4724');

    it('builds the installer commands of docs/node-install.md for the given Hub address', () => {
      expect(c.linux).to.equal('sudo bash install-node.sh --hub-url https://hub.lab:4724');
      expect(c.macos).to.equal('bash install-node.sh --hub-url https://hub.lab:4724');
      expect(c.unattended).to.equal(
        'bash install-node.sh --hub-url https://hub.lab:4724 --enrollment-token-file FILE',
      );
    });

    it('never takes a token: it has no way to put one on a command line', () => {
      expect(installCommands.length).to.equal(1);
      for (const line of Object.values(c)) {
        expect(line).to.not.match(/xne_|XENON_ENROLLMENT_TOKEN|--enrollment-token(?!-file)/);
      }
    });

    it('quotes an address a shell would not pass through unchanged', () => {
      expect(installCommands("http://hub.lab:4723/$(id)'x").macos).to.equal(
        `bash install-node.sh --hub-url 'http://hub.lab:4723/$(id)'\\''x'`,
      );
    });
  });
});
