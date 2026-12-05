import { expect } from 'chai';
import { liveVideoUnavailable } from '../../web/src/liveVideo';

describe('dashboard: why live screens are unavailable', () => {
  it('says nothing when the page can decode', () => {
    expect(
      liveVideoUnavailable({ isSecureContext: true, hasDecoder: true, host: 'h', port: '' }),
    ).to.equal(null);
  });

  it('blames the plain-HTTP address, not the browser, and says where to open it instead', () => {
    // Seen on hardware: Chrome 156 at http://<mac>.local:4723 has no VideoDecoder.
    const why = liveVideoUnavailable({
      isSecureContext: false,
      hasDecoder: false,
      host: 'lab-mac.local',
      port: '4723',
    });
    expect(why).to.contain('HTTPS or localhost');
    expect(why).to.contain('lab-mac.local');
    expect(why).to.contain('http://localhost:4723');
    expect(why).not.to.contain('Chrome');
  });

  it("behind a proxy with no port, suggests the Hub's own default port, not the proxy's", () => {
    const why = liveVideoUnavailable({
      isSecureContext: false,
      hasDecoder: false,
      host: 'lab.example',
      port: '',
    });
    expect(why).to.contain('http://localhost:4723');
  });

  it('points at the browser only when the page is secure and still has no decoder', () => {
    const why = liveVideoUnavailable({
      isSecureContext: true,
      hasDecoder: false,
      host: 'lab.example',
      port: '',
    });
    expect(why).to.contain('WebCodecs is missing');
  });
});
