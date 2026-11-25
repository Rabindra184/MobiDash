import { expect } from 'chai';
import { createHash } from 'crypto';
import {
  certificateMatchesPin,
  checkPeerCertificate,
  isNodeChannelPath,
  parseNodeTlsConfig,
} from '../../src/node-gateway/NodeTls';

const raw = Buffer.from('a DER certificate');
const sha = createHash('sha256').update(raw).digest('hex');
const now = Date.parse('2026-11-22T12:00:00Z');
const valid = { raw, valid_from: 'Nov 21 00:00:00 2026 GMT', valid_to: 'Nov 21 00:00:00 2031 GMT' };

describe('Node mutual TLS (ADR-0016)', () => {
  describe('checkPeerCertificate', () => {
    it('hashes the DER of a certificate inside its validity period', () => {
      expect(checkPeerCertificate(valid, now)).to.deep.equal({ ok: true, sha256: sha });
    });

    it('refuses no certificate: the empty object Node returns without one', () => {
      expect(checkPeerCertificate({}, now).ok).to.equal(false);
      expect(checkPeerCertificate(null, now).ok).to.equal(false);
      expect(checkPeerCertificate({ ...valid, raw: Buffer.alloc(0) }, now).ok).to.equal(false);
    });

    it('refuses an expired certificate and one not valid yet', () => {
      const expired = checkPeerCertificate({ ...valid, valid_to: 'Nov 22 11:00:00 2026 GMT' }, now);
      expect(expired).to.deep.equal({ ok: false, reason: 'client certificate has expired' });
      const early = checkPeerCertificate({ ...valid, valid_from: 'Nov 23 00:00:00 2026 GMT' }, now);
      expect(early).to.deep.equal({ ok: false, reason: 'client certificate is not valid yet' });
      expect(checkPeerCertificate({ raw }, now).ok).to.equal(false);
    });
  });

  describe('certificateMatchesPin', () => {
    it('accepts only the pinned certificate, with or without mutual TLS', () => {
      const pinned = { certificateSha256: sha };
      expect(certificateMatchesPin(pinned, sha, true)).to.equal(true);
      expect(certificateMatchesPin(pinned, 'b'.repeat(64), true)).to.equal(false);
      // Turning mutual TLS off is no way around a pin.
      expect(certificateMatchesPin(pinned, null, false)).to.equal(false);
    });

    it('lets an unpinned Node in only where certificates are not asked for', () => {
      expect(certificateMatchesPin({ certificateSha256: null }, null, false)).to.equal(true);
      expect(certificateMatchesPin({ certificateSha256: null }, sha, true)).to.equal(false);
    });
  });

  it('knows the four Node channel paths', () => {
    expect(isNodeChannelPath('/ws/nodes')).to.equal(true);
    expect(isNodeChannelPath('/ws/nodes/media/s')).to.equal(true);
    expect(isNodeChannelPath('/ws/nodes/tunnel/t')).to.equal(true);
    expect(isNodeChannelPath('/ws/nodes/net/c')).to.equal(true);
    expect(isNodeChannelPath('/xenon/api/v1/network-tunnels/t/connect')).to.equal(false);
    expect(isNodeChannelPath('/xenon/api/v1/devices/x/screen')).to.equal(false);
    expect(isNodeChannelPath('/ws/nodesx')).to.equal(false);
  });

  describe('parseNodeTlsConfig', () => {
    it('is off when nothing is set', () => {
      expect(parseNodeTlsConfig({})).to.equal(null);
    });

    it('reads port, certificate, key and host', () => {
      expect(
        parseNodeTlsConfig({
          XENON_NODE_TLS_PORT: '4724',
          XENON_NODE_TLS_CERT: '/etc/xenon/hub.pem',
          XENON_NODE_TLS_KEY: '/etc/xenon/hub.key',
          XENON_NODE_TLS_HOST: '0.0.0.0',
        }),
      ).to.deep.equal({
        port: 4724,
        certFile: '/etc/xenon/hub.pem',
        keyFile: '/etc/xenon/hub.key',
        host: '0.0.0.0',
      });
    });

    it('refuses to start on a partial or bad setting rather than run without mutual TLS', () => {
      expect(() => parseNodeTlsConfig({ XENON_NODE_TLS_PORT: '4724' })).to.throw(/together/);
      expect(() =>
        parseNodeTlsConfig({
          XENON_NODE_TLS_PORT: 'nope',
          XENON_NODE_TLS_CERT: 'c',
          XENON_NODE_TLS_KEY: 'k',
        }),
      ).to.throw(/port/);
    });
  });
});
