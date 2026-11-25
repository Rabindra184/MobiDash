import { expect } from 'chai';
import { networkRequestOf } from '../../src/automation/AutomationService';
import {
  FRAME_ACK,
  FRAME_DATA,
  FRAME_OPEN,
  MAX_DATA_BYTES,
  decodeFrame,
  encodeFrame,
  hostAllowed,
  parseTarget,
} from '../../src/network/frames';
import { TunnelInputError, parseHosts } from '../../src/network/NetworkTunnelService';

describe('network tunnel frames and allowlists (ADR-0025)', () => {
  it('round-trips frames and rejects malformed ones', () => {
    const f = decodeFrame(encodeFrame(FRAME_OPEN, 0xfffffffe, 'a.b:443'))!;
    expect([f.type, f.stream, f.payload.toString()]).to.deep.equal([
      FRAME_OPEN,
      0xfffffffe,
      'a.b:443',
    ]);
    expect(decodeFrame(Buffer.from([9, 0, 0, 0, 1]))).to.equal(null);
    expect(decodeFrame(Buffer.from([1, 0, 0]))).to.equal(null);
    expect(decodeFrame(encodeFrame(FRAME_DATA, 1, Buffer.alloc(MAX_DATA_BYTES + 1)))).to.equal(
      null,
    );
    expect(decodeFrame(encodeFrame(FRAME_ACK, 1, Buffer.alloc(3)))).to.equal(null);
    expect(decodeFrame(encodeFrame(FRAME_OPEN, 1, ''))).to.equal(null);
  });

  it('canonicalises hosts and refuses malformed entries', () => {
    expect(
      parseHosts(['Staging.Corp:443', '*.Internal:*', '[::1]:80', '*:*', 'staging.corp:443']),
    ).to.deep.equal(['staging.corp:443', '*.internal:*', '[::1]:80', '*:*']);
    for (const bad of [[], ['x'], ['x:0'], ['x:65536'], ['a b:1'], ['*.:1'], ['x:*1'], 'x:1']) {
      expect(() => parseHosts(bad), JSON.stringify(bad)).to.throw(TunnelInputError);
    }
    expect(() => parseHosts(Array.from({ length: 65 }, (_, i) => `h${i}:1`))).to.throw(
      TunnelInputError,
    );
  });

  it('matches exact hosts, suffixes, any host and ports', () => {
    const hosts = ['staging.corp:443', '*.internal:*', 'localhost:3000'];
    const ok = (t: string) => hostAllowed(hosts, parseTarget(t)!);
    expect(ok('staging.corp:443')).to.equal(true);
    expect(ok('STAGING.corp.:443')).to.equal(true);
    expect(ok('staging.corp:80')).to.equal(false);
    expect(ok('api.internal:9')).to.equal(true);
    expect(ok('internal:9')).to.equal(false);
    expect(ok('evilinternal:9')).to.equal(false);
    expect(ok('localhost:3000')).to.equal(true);
    expect(ok('127.0.0.1:3000')).to.equal(false);
    expect(hostAllowed(['*:*'], parseTarget('[fe80::1]:22')!)).to.equal(true);
    expect(parseTarget('nohost')).to.equal(null);
    expect(parseTarget('a:0')).to.equal(null);
    expect(parseTarget('a b:1')).to.equal(null);
  });

  it('reads the session capabilities for a tunnel', () => {
    expect(networkRequestOf({ platformName: 'Android' })).to.equal(null);
    expect(
      networkRequestOf({ 'xenon:networkTunnel': 't', 'xenon:networkPorts': [3000, 3000] }),
    ).to.deep.equal({
      tunnelId: 't',
      ports: [3000],
      proxy: true,
    });
    expect(networkRequestOf({ 'xenon:networkPorts': [1] })).to.be.a('string');
    expect(networkRequestOf({ 'xenon:networkTunnel': 7 })).to.be.a('string');
    expect(networkRequestOf({ 'xenon:networkTunnel': 't', 'xenon:networkPorts': [0] })).to.be.a(
      'string',
    );
    expect(networkRequestOf({ 'xenon:networkTunnel': 't', 'xenon:networkProxy': 'no' })).to.be.a(
      'string',
    );
    expect(networkRequestOf({ 'xenon:networkTunnel': 't', 'xenon:networkProxy': false })).to.match(
      /nothing to route/,
    );
  });
});
