// packages/node/src/wda/WDAClient.ts
import axios from 'axios';
import http from 'http';
import { spawn, ChildProcess, execFile } from 'child_process';
import readline from 'readline';
import { promisify } from 'util';
import { createLogger } from '@xenon/core';

const execFilePromise = promisify(execFile);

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

interface LogStreamEntry {
  proc: ChildProcess;
  buffer: string[];
  lastAccess: number;
  idleTimer: NodeJS.Timeout | null;
}

const LOG_BUFFER_MAX = 2000;
const LOG_IDLE_TIMEOUT_MS = 120_000; // 2 min

// Allowlists for executeShell — scoped tight on purpose.
const SIMCTL_COMMANDS = ['listapps', 'get_app_container', 'list', 'getenv'];
const GENERIC_COMMANDS = ['ls', 'ps', 'top', 'whoami', 'date', 'uptime', 'netstat', 'id'];

export class WDAClient {
  private wdaConnectionCache: Map<string, WDAConnection> = new Map();
  private commandQueues: Map<string, Promise<any>> = new Map();
  private typeBuffers: Map<string, TypeBuffer> = new Map();
  private portResolver: WDAPortResolver | null = null;
  private logStreams: Map<string, LogStreamEntry> = new Map();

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

  async swipe(
    udid: string,
    x: number,
    y: number,
    endX: number,
    endY: number,
    duration: number,
  ): Promise<void> {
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
        await this.sendWDACommand(udid, 'post', '/wda/type', { text: keyboardKeys[n] }).catch(
          () => {},
        );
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
    try {
      const res = await this.sendWDACommand(udid, 'post', '/wda/getPasteboard', {
        contentType: 'plaintext',
      });
      return this.parsePasteboardResponse(res?.data);
    } catch {
      return '';
    }
  }

  async setClipboard(udid: string, content: string): Promise<void> {
    try {
      await this.sendWDACommand(udid, 'post', '/wda/setPasteboard', {
        content: Buffer.from(content).toString('base64'),
        contentType: 'plaintext',
      });
    } catch {
      /* best effort — WDA session may not be active */
    }
  }

  async lock(udid: string): Promise<void> {
    try {
      await this.sendWDACommand(udid, 'post', '/wda/lock', {});
    } catch {
      /* best effort */
    }
  }

  async unlock(udid: string): Promise<void> {
    try {
      await this.sendWDACommand(udid, 'post', '/wda/unlock', {});
    } catch {
      /* best effort */
    }
  }

  /**
   * Returns true when WDA reports `ready:true` on `/status`. Retries twice on
   * transient errors (ECONNRESET / timeout / 5xx) with exponential backoff.
   */
  async verifyWDAStatus(udid: string): Promise<boolean> {
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        const res = await this.sendWDACommand(udid, 'get', '/status');
        return res?.data?.value?.ready === true;
      } catch (err: any) {
        const transient =
          err?.code === 'ECONNRESET' ||
          err?.code === 'ETIMEDOUT' ||
          err?.code === 'ECONNABORTED' ||
          (err?.response && err.response.status >= 500);
        if (!transient || attempt === 2) return false;
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** attempt, 2000)));
      }
    }
    return false;
  }

  /**
   * Universal parser for WDA pasteboard response formats. Handles:
   *   - raw strings
   *   - { value: string }
   *   - { value: { string|content|plaintext|text } }
   *   - base64-encoded plaintext (auto-decoded)
   *   - alt top-level keys: content / result / data
   */
  private parsePasteboardResponse(data: any): string {
    if (data == null) return '';
    if (typeof data === 'string') return data;

    let value: any = data?.value;
    if (!value) {
      if (typeof data?.content === 'string') value = data.content;
      else if (typeof data?.result === 'string') value = data.result;
      else if (typeof data?.data === 'string') value = data.data;
    }
    if (value && typeof value === 'object') {
      value = value.string || value.content || value.value || value.plaintext || value.text || '';
    }
    if (!value || typeof value !== 'string') return '';

    value = value.trim();
    if (!value) return '';

    // Heuristic base64 decode — only when string looks plausibly base64.
    if (value.length > 8 && /^[A-Za-z0-9+/]+=*$/.test(value) && value.length % 4 === 0) {
      try {
        const decoded = Buffer.from(value, 'base64').toString('utf8');
        // eslint-disable-next-line no-control-regex
        if (!/[\x00-\x08\x0E-\x1F]/.test(decoded)) return decoded;
      } catch {
        /* keep original */
      }
    }
    return value;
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

  /**
   * Reads device logs. Simulators use one-shot `xcrun simctl spawn … log show`
   * over a 10s window — no persistent process needed. Real devices use a
   * persistent `idevicesyslog` process with a ring buffer; each call drains
   * the buffered lines. The process self-cleans after LOG_IDLE_TIMEOUT_MS.
   */
  async getLogs(udid: string, opts: { isSimulator?: boolean } = {}): Promise<string> {
    const isSimulator = opts.isSimulator ?? true;

    if (isSimulator) {
      try {
        const { stdout } = await execFilePromise(
          'xcrun',
          ['simctl', 'spawn', udid, 'log', 'show', '--last', '10s', '--style', 'compact'],
          { maxBuffer: 10 * 1024 * 1024 },
        );
        return stdout;
      } catch (err: any) {
        log.debug(`simctl log show failed for ${udid}: ${err.message}`);
        return '';
      }
    }

    // Real device path — persistent idevicesyslog process w/ ring buffer.
    this.ensureLogStream(udid, 'idevicesyslog', ['-u', udid]);
    const entry = this.logStreams.get(udid);
    if (!entry) return '';

    entry.lastAccess = Date.now();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.stopLogStream(udid), LOG_IDLE_TIMEOUT_MS);

    const lines = entry.buffer.splice(0, entry.buffer.length);
    return lines.join('\n');
  }

  private ensureLogStream(udid: string, command: string, args: string[]): void {
    if (this.logStreams.has(udid)) return;
    let proc: ChildProcess;
    try {
      proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err: any) {
      log.warn(`logStream spawn failed for ${udid}: ${err.message}`);
      return;
    }

    const entry: LogStreamEntry = { proc, buffer: [], lastAccess: Date.now(), idleTimer: null };
    if (proc.stdout) {
      const rl = readline.createInterface({ input: proc.stdout, terminal: false });
      rl.on('line', (line: string) => {
        if (!line.trim()) return;
        entry.buffer.push(line);
        if (entry.buffer.length > LOG_BUFFER_MAX) {
          entry.buffer.splice(0, entry.buffer.length - LOG_BUFFER_MAX);
        }
      });
    }
    proc.stderr?.on('data', () => {
      /* swallow noise */
    });
    proc.on('error', () => {
      this.logStreams.delete(udid);
    });
    proc.on('exit', () => {
      this.logStreams.delete(udid);
    });
    this.logStreams.set(udid, entry);
  }

  private stopLogStream(udid: string): void {
    const entry = this.logStreams.get(udid);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (entry.proc && !entry.proc.killed) entry.proc.kill('SIGKILL');
    this.logStreams.delete(udid);
  }

  /**
   * Executes a narrow set of device-inspection commands. Only allow-listed
   * tokens (simctl-scoped + generic shell introspection) are permitted.
   */
  async executeShell(
    udid: string,
    command: string,
    opts: { isSimulator?: boolean } = {},
  ): Promise<string> {
    const isSimulator = opts.isSimulator ?? true;
    const safe = command.trim();
    if (!safe) throw new Error('executeShell: empty command');

    const first = safe.split(/\s+/)[0];
    const simctlAllowed = SIMCTL_COMMANDS.includes(first);
    const genericAllowed = GENERIC_COMMANDS.some((p) => safe.startsWith(p));

    if (!simctlAllowed && !genericAllowed) {
      throw new Error(`Command '${safe}' is not allowed for security reasons`);
    }

    const args = safe.split(/\s+/);
    if (simctlAllowed && isSimulator) {
      const [cmd, ...rest] = args;
      const { stdout } = await execFilePromise('xcrun', ['simctl', cmd, udid, ...rest]);
      return stdout;
    }
    if (simctlAllowed && !isSimulator) {
      throw new Error(`Command '${first}' is simulator-only`);
    }
    if (genericAllowed && isSimulator) {
      const { stdout } = await execFilePromise('xcrun', ['simctl', 'spawn', udid, ...args]);
      return stdout;
    }
    throw new Error(`Command '${first}' not runnable in current context`);
  }

  /**
   * Terminate any in-flight log streams. Call on shutdown.
   */
  cleanupLogStreams(): void {
    for (const udid of [...this.logStreams.keys()]) this.stopLogStream(udid);
  }
}
