import { expect }       from 'chai';
import { parseNodeConfig } from '../src/config';

describe('Node Config', () => {
  it('should parse standalone mode when XENON_HUB_URL is not set', () => {
    const config = parseNodeConfig({ XENON_APPIUM_PORT: '4724' });
    expect(config.isStandalone).to.be.true;
    expect(config.hubUrl).to.be.null;
  });

  it('should parse connected mode when XENON_HUB_URL is set', () => {
    const config = parseNodeConfig({
      XENON_HUB_URL:      'ws://hub:4723',
      XENON_NODE_TOKEN:   'secret',
      XENON_APPIUM_PORT:  '4724',
    });
    expect(config.isStandalone).to.be.false;
    expect(config.hubUrl).to.equal('ws://hub:4723');
    expect(config.nodeToken).to.equal('secret');
  });

  it('should throw if XENON_HUB_URL is set but XENON_NODE_TOKEN is missing', () => {
    expect(() =>
      parseNodeConfig({ XENON_HUB_URL: 'ws://hub:4723' })
    ).to.throw('XENON_NODE_TOKEN');
  });

  it('should default appiumPort to 4724', () => {
    const config = parseNodeConfig({});
    expect(config.appiumPort).to.equal(4724);
  });
});
