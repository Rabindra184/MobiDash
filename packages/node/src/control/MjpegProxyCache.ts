import { UniversalMjpegProxy } from '../stream/UniversalMjpegProxy';

export class MjpegProxyCache {
  private cache: Map<string, UniversalMjpegProxy> = new Map();

  getOrCreate(udid: string, url: string): UniversalMjpegProxy {
    const existing = this.cache.get(udid);
    if (existing && existing.url === url) return existing;

    if (existing) existing.stop();
    const proxy = new UniversalMjpegProxy(url);
    this.cache.set(udid, proxy);
    return proxy;
  }

  remove(udid: string): void {
    const existing = this.cache.get(udid);
    if (existing) {
      existing.stop();
      this.cache.delete(udid);
    }
  }

  clearAll(): void {
    for (const proxy of this.cache.values()) {
      proxy.stop();
    }
    this.cache.clear();
  }
}
