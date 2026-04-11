import { expect } from 'chai';
import sinon from 'sinon';
import { UniversalMjpegProxy } from '../../src/stream/UniversalMjpegProxy';
import { MjpegProxyCache } from '../../src/control/MjpegProxyCache';

describe('UniversalMjpegProxy', () => {
  it('should store the upstream URL', () => {
    const proxy = new UniversalMjpegProxy('http://127.0.0.1:9100');
    expect(proxy.url).to.equal('http://127.0.0.1:9100');
  });

  it('should stop without error when not started', () => {
    const proxy = new UniversalMjpegProxy('http://127.0.0.1:9100');
    expect(() => proxy.stop()).to.not.throw();
  });
});

describe('MjpegProxyCache', () => {
  let cache: MjpegProxyCache;

  beforeEach(() => {
    cache = new MjpegProxyCache();
  });

  afterEach(() => {
    cache.clearAll();
  });

  it('should create and cache a proxy for a device', () => {
    const proxy = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy).to.not.be.null;
    expect(proxy.url).to.equal('http://127.0.0.1:9100');
  });

  it('should return cached proxy for same device and URL', () => {
    const proxy1 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy1).to.equal(proxy2);
  });

  it('should replace proxy when URL changes', () => {
    const proxy1 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9200');
    expect(proxy2).to.not.equal(proxy1);
    expect(proxy2.url).to.equal('http://127.0.0.1:9200');
  });

  it('should remove a specific proxy', () => {
    cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    cache.remove('device1');
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy2).to.not.be.undefined;
  });

  it('should clear all proxies', () => {
    cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    cache.getOrCreate('device2', 'http://127.0.0.1:9200');
    cache.clearAll();
  });
});
