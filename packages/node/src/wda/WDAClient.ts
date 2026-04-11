// packages/node/src/wda/WDAClient.ts
import axios from 'axios';
import http from 'http';
import { createLogger } from '@xenon/core';

const log = createLogger('WDAClient');

interface WDAConnection {
  host: string;
  pathPrefix: string;
  sessionId?: string;
}

interface TypeBuffer {
  text: string;
  timer: NodeJS.Timeout | null;
  pending: boolean;
}

export interface WDAPortResolver {
  getWDAPort(udid: string): number | undefined;
  getWDASessionId(udid: string): string | undefined;
  setWDASessionId(udid: string, sessionId: string): void;
}

export class WDAClient {
  private wdaConnectionCache: Map<string, WDAConnection> = new Map();
  private commandQueues: Map<string, Promise<any>> = new Map();
  private typeBuffers: Map<string, TypeBuffer> = new Map();
  private portResolver: WDAPortResolver | null = null;

  setPortResolver(resolver: WDAPortResolver): void {
    this.portResolver = resolver;
  }

  private isStatusEndpoint(endpoint: string): boolean {
    return ['/status', '/health', '/wda/healthcheck'].includes(endpoint);
  }

  private async executeSerializedCommand<T>(udid: string, action: () => Promise<T>): Promise<T> {
    const currentQueue = this.commandQueues.get(udid) || Promise.resolve();
    const nextInQueue = currentQueue
      .catch(() => {})
      .then(() => action())
      .finally(() => {
        if (this.commandQueues.get(udid) === nextInQueue) {
          this.commandQueues.delete(udid);
        }
      });
    this.commandQueues.set(udid, nextInQueue);
    return nextInQueue;
  }

  async sendWDACommand(
    udid: string,
    method: 'get' | 'post',
    endpoint: string,
    data?: any,
    options?: { useSessionPath?: boolean },
  ): Promise<any> {
    // Status/health endpoints bypass the queue for fast fail-over
    if (this.isStatusEndpoint(endpoint) || (method === 'get' && endpoint === '/sessions')) {
      return this.performWDACommand(udid, method, endpoint, data, 0, options);
    }
    return this.executeSerializedCommand(udid, () =>
      this.performWDACommand(udid, method, endpoint, data, 0, options),
    );
  }

  private async performWDACommand(
    udid: string,
    method: 'get' | 'post',
    endpoint: string,
    data?: any,
    retryCount = 0,
    options?: { useSessionPath?: boolean },
  ): Promise<any> {
    const port = this.portResolver?.getWDAPort(udid);
    if (!port) throw new Error(`WDA port not available for ${udid}`);

    const cacheKey = `${udid}:${port}`;
    let cached = this.wdaConnectionCache.get(cacheKey);

    // Try to recover session ID from stream service
    if (!cached?.sessionId && this.portResolver) {
      const sid = this.portResolver.getWDASessionId(udid);
      if (sid) {
        cached = { host: '127.0.0.1', pathPrefix: `/session/${sid}`, sessionId: sid };
        this.wdaConnectionCache.set(cacheKey, cached);
      }
    }

    const prefixes = cached?.sessionId ? [`/session/${cached.sessionId}`] : ['', '/session/any'];
    let lastError: any;

    const hosts = cached?.host ? [cached.host, '127.0.0.1'] : ['127.0.0.1'];
    // Deduplicate
    const uniqueHosts = [...new Set(hosts)];

    for (const targetHost of uniqueHosts) {
      const targetPort = targetHost !== '127.0.0.1' ? 8100 : port;

      for (const prefix of prefixes) {
        try {
          const isSessionless = !options?.useSessionPath && this.isStatusEndpoint(endpoint);
          const url = `http://${targetHost}:${targetPort}${isSessionless ? '' : prefix}${endpoint}`;

          const isHeavyCommand =
            endpoint.includes('screenshot') ||
            endpoint.includes('source') ||
            endpoint.includes('swipe') ||
            endpoint.includes('touchAndHold') ||
            endpoint.includes('actions');
          const timeout = isHeavyCommand ? 30000 : 5000;

          const res =
            method === 'post'
              ? await axios.post(url, data || {}, { timeout })
              : await axios.get(url, { timeout });

          // Cache session ID if returned
          const sid = res.data?.sessionId || res.data?.value?.sessionId;
          if (sid && sid !== cached?.sessionId) {
            log.debug(`Detected new WDA session ID: ${sid} via ${targetHost}`);
            this.wdaConnectionCache.set(cacheKey, {
              host: targetHost,
              pathPrefix: `/session/${sid}`,
              sessionId: sid,
            });
            this.portResolver?.setWDASessionId(udid, sid);
          }

          return res;
        } catch (err: any) {
          lastError = err;

          if (err.response && retryCount < 2) {
            const status = err.response.status;
            if (status === 404 && prefixes[0]?.includes('/session/')) {
              // Dead session -- reset cache and retry
              const NON_FATAL_ENDPOINTS = ['execute', 'homescreen', 'pressButton'];
              if (NON_FATAL_ENDPOINTS.some((e) => endpoint.includes(e))) throw err;

              log.warn(`WDA session appears dead for ${udid}. Resetting...`);
              this.wdaConnectionCache.delete(cacheKey);
              this.portResolver?.setWDASessionId(udid, '');
              return this.performWDACommand(udid, method, endpoint, data, retryCount + 1, options);
            }

            if (status === 500) {
              log.warn(`Transient WDA error (500) for ${udid}, retrying...`);
              await new Promise((r) => setTimeout(r, 1000));
              return this.performWDACommand(udid, method, endpoint, data, retryCount + 1, options);
            }
          }
        }
      }
    }
    throw lastError;
  }

  async ensureWDASession(udid: string, port: number): Promise<string | null> {
    try {
      const res = await axios.post(
        `http://127.0.0.1:${port}/session`,
        { capabilities: { alwaysMatch: { bundleId: 'com.apple.springboard' } } },
        { timeout: 10000 },
      );
      const sid = res.data?.sessionId || res.data?.value?.sessionId;
      if (sid) {
        this.wdaConnectionCache.set(`${udid}:${port}`, {
          host: '127.0.0.1',
          pathPrefix: `/session/${sid}`,
          sessionId: sid,
        });
        this.portResolver?.setWDASessionId(udid, sid);
        return sid;
      }
    } catch (e: any) {
      log.debug(`Failed to ensure WDA session for ${udid}: ${e.message}`);
    }
    return null;
  }

  async recoverWDASession(udid: string, port: number): Promise<string | null> {
    try {
      const res = await axios.get(`http://127.0.0.1:${port}/sessions`, { timeout: 5000 });
      const sid = res.data?.value?.[0]?.id;
      if (sid) {
        this.wdaConnectionCache.set(`${udid}:${port}`, {
          host: '127.0.0.1',
          pathPrefix: `/session/${sid}`,
          sessionId: sid,
        });
        this.portResolver?.setWDASessionId(udid, sid);
        return sid;
      }
    } catch (e: any) {
      log.debug(`Failed to recover WDA session for ${udid}: ${e.message}`);
    }
    return null;
  }

  // --- Touch/Input Actions ---

  async tap(udid: string, x: number, y: number): Promise<void> {
    await this.sendWDACommand(udid, 'post', '/actions', {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 50 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  }

  async swipe(udid: string, x: number, y: number, endX: number, endY: number, duration: number): Promise<void> {
    try {
      await this.sendWDACommand(udid, 'post', '/actions', {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerMove', duration: 500, x: Math.round(endX), y: Math.round(endY) },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    } catch {
      // Fallback: coordinate-based swipe for older WDA
      try {
        await this.sendWDACommand(udid, 'post', '/wda/swipe', {
          startX: Math.round(x),
          startY: Math.round(y),
          endX: Math.round(endX),
          endY: Math.round(endY),
          delay: duration / 1000,
        });
      } catch {
        // Fallback: direction-based swipe
        let direction = 'up';
        if (Math.abs(endX - x) > Math.abs(endY - y)) {
          direction = endX > x ? 'right' : 'left';
        } else {
          direction = endY > y ? 'down' : 'up';
        }
        await this.sendWDACommand(udid, 'post', '/wda/swipe', { direction });
      }
    }
  }

  async typeText(udid: string, text: string): Promise<void> {
    const b = this.typeBuffers.get(udid) || { text: '', timer: null, pending: false };
    this.typeBuffers.set(udid, b);
    b.text += text;
    if (b.timer) clearTimeout(b.timer);
    if (!b.pending) {
      b.timer = setTimeout(() => this.flushTypeBuffer(udid), 150);
    }
  }

  private async flushTypeBuffer(udid: string): Promise<void> {
    const b = this.typeBuffers.get(udid);
    if (!b || !b.text) return;
    const t = b.text;
    b.text = '';
    b.timer = null;
    b.pending = true;
    try {
      await this.sendWDACommand(udid, 'post', '/wda/type', { text: t });
    } finally {
      b.pending = false;
      if (b.text) setTimeout(() => this.flushTypeBuffer(udid), 50);
    }
  }

  async pressKey(udid: string, key: string | number): Promise<void> {
    const n = key.toString().toLowerCase();

    const hardwareButtons: Record<string, string> = {
      home: 'home',
      '3': 'home',
      volumeup: 'volumeUp',
      volumedown: 'volumeDown',
      volume_up: 'volumeUp',
      volume_down: 'volumeDown',
    };

    if (hardwareButtons[n]) {
      try {
        await this.sendWDACommand(udid, 'post', '/wda/pressButton', { name: hardwareButtons[n] });
      } catch (e: any) {
        if (hardwareButtons[n] === 'home') {
          await this.sendWDACommand(udid, 'post', '/wda/homescreen', {}).catch(() => {});
        }
      }
      return;
    }

    const keyboardKeys: Record<string, string> = {
      enter: '\n',
      backspace: '\b',
      delete: '\b',
      tab: '\t',
      escape: '\x1b',
    };

    if (keyboardKeys[n]) {
      try {
        await this.sendWDACommand(udid, 'post', '/wda/keys', { value: [keyboardKeys[n]] });
      } catch {
        await this.sendWDACommand(udid, 'post', '/wda/type', { text: keyboardKeys[n] }).catch(() => {});
      }
      return;
    }

    try {
      await this.sendWDACommand(udid, 'post', '/wda/pressButton', { name: n });
    } catch {
      log.debug(`Generic pressButton failed for '${n}'`);
    }
  }

  async getScreenshot(udid: string): Promise<string> {
    const res = await this.sendWDACommand(udid, 'get', '/screenshot');
    return res.data?.value?.screenshot || res.data?.value || '';
  }

  async getClipboard(udid: string): Promise<string> {
    const res = await this.sendWDACommand(udid, 'post', '/wda/getPasteboard', { contentType: 'plaintext' });
    return res.data?.value || '';
  }

  async touchAndHold(udid: string, x: number, y: number, duration: number): Promise<void> {
    await this.sendWDACommand(udid, 'post', '/actions', {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  }

  clearCache(udid: string): void {
    for (const key of this.wdaConnectionCache.keys()) {
      if (key.startsWith(udid)) this.wdaConnectionCache.delete(key);
    }
  }
}
