// packages/node/src/stream/IOSStreamService.ts
import { spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { exec as execCb } from 'child_process';
import path from 'path';
import os from 'os';
import http from 'http';
import net from 'net';
import fs from 'fs';
import axios from 'axios';
import { createLogger } from '@xenon/core';
import type { IDeviceStore } from '../control/DeviceResolver';

const log = createLogger('IOSStream');
const execCmd = promisify(execCb);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

interface IOSStreamSession {
  udid: string;
  wdaProcess: ChildProcess | null;
  forwardWDAProcess: ChildProcess | null;
  forwardMJPEGProcess: ChildProcess | null;
  tunnelProcess: ChildProcess | null;
  wdaPort: number;
  mjpegPort: number;
  sessionId?: string;
  status: 'starting' | 'running' | 'stopped' | 'error';
  lastError?: string;
  startedAt?: Date;
  lastViewerAt: number;
  viewerCount: number;
  screenWidth?: number;
  screenHeight?: number;
}

interface IOSStreamOptions {
  enableWatchdog?: boolean;
  goIOSPath?: string;
  idleTimeoutMs?: number;
  recoveryCooldownMs?: number;
}

export class IOSStreamService {
  private sessions: Map<string, IOSStreamSession> = new Map();
  private startPromises: Map<string, Promise<{ wdaPort: number; mjpegPort: number }>> = new Map();
  private recoveryCooldowns: Map<string, number> = new Map();
  private wdaSessionIds: Map<string, string> = new Map();
  private watchdogTimer: NodeJS.Timeout | null = null;

  private readonly RECOVERY_COOLDOWN_MS: number;
  public goIOSPath: string;

  constructor(
    private deviceStore: IDeviceStore,
    private options: IOSStreamOptions = {},
  ) {
    this.RECOVERY_COOLDOWN_MS = options.recoveryCooldownMs || 30000;
    this.goIOSPath = options.goIOSPath || this.detectGoIOSPath();
    if (options.enableWatchdog !== false) {
      this.startWatchdog();
    }
  }

  private detectGoIOSPath(): string {
    const cachePath = path.join(os.homedir(), '.cache', 'xenon', 'goIOS');
    return path.join(cachePath, 'ios');
  }

  private startWatchdog(): void {
    const idleTimeout = this.options.idleTimeoutMs || 600000;
    this.watchdogTimer = setInterval(async () => {
      for (const [udid, session] of this.sessions.entries()) {
        const now = Date.now();
        if (session.status === 'running') {
          if (now - session.lastViewerAt > idleTimeout && session.viewerCount === 0) {
            const device = await this.deviceStore.findDevice({ udid });
            if (device && (device as any).busy) {
              session.lastViewerAt = Date.now();
              continue;
            }
            log.info(`[${udid}] Watchdog: stopping idle iOS stream`);
            this.stopStream(udid);
            continue;
          }

          // Health check
          const isAlive = await this.isStreamResponsive(udid);
          if (!isAlive && this.canAttemptRecovery(udid)) {
            const device = await this.deviceStore.findDevice({ udid });
            if (device && (device as any).busy) continue;
            log.warn(`Watchdog detected failure for ${udid}. Attempting healing...`);
            this.markRecoveryAttempt(udid);
            try {
              await this.startStream(udid);
            } catch (e: any) {
              log.error(`Watchdog healing failed for ${udid}: ${e.message}`);
            }
          }
        }
      }
    }, 3600000);
  }

  // --- Session ID Management ---

  public setWDASessionId(udid: string, sessionId: string): void {
    this.wdaSessionIds.set(udid, sessionId);
    const session = this.sessions.get(udid);
    if (session) session.sessionId = sessionId;
  }

  public getWDASessionId(udid: string): string | undefined {
    return this.wdaSessionIds.get(udid);
  }

  // --- Recovery Cooldown ---

  private canAttemptRecovery(udid: string): boolean {
    const last = this.recoveryCooldowns.get(udid);
    if (!last) return true;
    return Date.now() - last >= this.RECOVERY_COOLDOWN_MS;
  }

  private markRecoveryAttempt(udid: string): void {
    this.recoveryCooldowns.set(udid, Date.now());
  }

  // --- Health Checks ---

  public async isWDARunning(wdaPort: number, retries = 2): Promise<boolean> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await axios.get(`http://127.0.0.1:${wdaPort}/status`, {
          timeout: 2500,
          httpAgent: new http.Agent({ keepAlive: false }),
          validateStatus: (status) => status === 200,
        });
        return response.data?.value?.ready === true;
      } catch (error: any) {
        const isTransient = error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED';
        if (isTransient && attempt < retries) {
          const backoff = Math.min(500 * Math.pow(2, attempt), 2000);
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        return false;
      }
    }
    return false;
  }

  public async isStreamResponsive(udid: string): Promise<boolean> {
    const session = this.sessions.get(udid);
    if (!session || session.status !== 'running') return false;

    const isWdaAlive = session.wdaProcess && session.wdaProcess.exitCode === null;
    if (!isWdaAlive) {
      log.warn(`[${udid}] WDA process is dead.`);
      return false;
    }

    const isTunnelAlive =
      (!session.forwardWDAProcess || session.forwardWDAProcess.exitCode === null) &&
      (!session.forwardMJPEGProcess || session.forwardMJPEGProcess.exitCode === null);
    if (!isTunnelAlive) {
      log.warn(`[${udid}] Tunnel processes are dead.`);
      return false;
    }

    return this.isWDARunning(session.wdaPort);
  }

  // --- Go-iOS Availability ---

  public async isGoIOSAvailable(): Promise<boolean> {
    try {
      return fs.existsSync(this.goIOSPath);
    } catch {
      return false;
    }
  }

  public async detectWDABundleId(udid: string): Promise<string | null> {
    try {
      const { stdout } = await execCmd(`"${this.goIOSPath}" apps --udid ${udid}`, {
        env: { ...process.env, ENABLE_GO_IOS_AGENT: 'yes' },
      });
      const apps = JSON.parse(stdout);
      const wda = apps.find(
        (a: any) =>
          a.CFBundleIdentifier?.includes('WebDriverAgentRunner') ||
          a.CFBundleName?.includes('WebDriverAgentRunner'),
      );
      return wda?.CFBundleIdentifier || null;
    } catch {
      return null;
    }
  }

  // --- Stream Lifecycle ---

  public async startStream(udid: string): Promise<{ wdaPort: number; mjpegPort: number }> {
    if (this.startPromises.has(udid)) return this.startPromises.get(udid)!;

    const existing = this.sessions.get(udid);
    if (existing && existing.status === 'running') {
      const isHealthy = await this.isWDARunning(existing.wdaPort);
      if (isHealthy) return { wdaPort: existing.wdaPort, mjpegPort: existing.mjpegPort };

      if (!this.canAttemptRecovery(udid)) {
        throw new Error('Stream recovery is in cooldown.');
      }
      await this.stopStream(udid);
    }

    const performStartup = async (): Promise<{ wdaPort: number; mjpegPort: number }> => {
      try {
        const device = await this.deviceStore.findDevice({ udid });
        if (!device) throw new Error(`Device ${udid} not found`);

        const wdaPort = (device as any).wdaLocalPort || await getFreePort();
        const mjpegPort = (device as any).mjpegServerPort || await getFreePort();

        await this.stopStream(udid);
        await this.killStaleProcesses(udid, wdaPort, mjpegPort);

        const session: IOSStreamSession = {
          udid,
          wdaProcess: null,
          forwardWDAProcess: null,
          forwardMJPEGProcess: null,
          tunnelProcess: null,
          wdaPort,
          mjpegPort,
          status: 'starting',
          startedAt: new Date(),
          lastViewerAt: Date.now(),
          viewerCount: 0,
        };
        this.sessions.set(udid, session);

        if (!(await this.isGoIOSAvailable())) throw new Error('go-ios not available');

        // Start port forwarding
        log.info(`Forwarding ${udid}: ${wdaPort}->8100, ${mjpegPort}->9100 using iproxy`);
        session.forwardWDAProcess = spawn('iproxy', ['-u', udid, `${wdaPort}:8100`]);
        session.forwardMJPEGProcess = spawn('iproxy', ['-u', udid, `${mjpegPort}:9100`]);

        // Start WDA
        const bundleId = (await this.detectWDABundleId(udid)) || 'com.qasecret.WebDriverAgentRunner.xctrunner';
        log.info(`Starting WDA ${bundleId} on ${udid}`);
        session.wdaProcess = spawn(this.goIOSPath, [
          'runwda', '--bundleid', bundleId, '--testrunnerbundleid', bundleId,
          '--xctestconfig', 'WebDriverAgentRunner.xctest', '--udid', udid,
        ], { env: { ...process.env, ENABLE_GO_IOS_AGENT: 'yes' } });

        // Wait for WDA to be ready (120s timeout)
        const timeout = 120000;
        const startTime = Date.now();
        while (Date.now() - startTime < timeout) {
          if (await this.isWDARunning(wdaPort)) {
            session.status = 'running';
            session.startedAt = new Date();

            // Update MJPEG settings on WDA
            try {
              await axios.post(`http://127.0.0.1:${wdaPort}/session/0/appium/settings`, {
                settings: { mjpegServerFramerate: 15, mjpegServerScreenshotQuality: 25 },
              }, { timeout: 5000 }).catch(() => {});
            } catch { /* non-critical */ }

            // Update device store
            try {
              await this.deviceStore.updateDevice(udid, (device as any).host, {
                wdaLocalPort: wdaPort,
                mjpegServerPort: mjpegPort,
              });
            } catch { /* non-critical */ }

            log.info(`WDA ready for ${udid} at port ${wdaPort}`);
            this.recoveryCooldowns.delete(udid);
            return { wdaPort, mjpegPort };
          }

          if (session.wdaProcess?.exitCode !== null && session.wdaProcess?.exitCode !== undefined) {
            throw new Error(`WDA process exited with code ${session.wdaProcess.exitCode}`);
          }

          await new Promise((r) => setTimeout(r, 1000));
        }
        throw new Error(`WDA failed to start within ${timeout / 1000}s`);
      } catch (error: any) {
        const session = this.sessions.get(udid);
        if (session) {
          session.status = 'error';
          session.lastError = error.message;
        }
        log.error(`Stream start failed for ${udid}: ${error.message}`);
        throw error;
      } finally {
        this.startPromises.delete(udid);
      }
    };

    const promise = performStartup();
    this.startPromises.set(udid, promise);
    return promise;
  }

  public async stopStream(udid: string): Promise<void> {
    const session = this.sessions.get(udid);
    if (!session) return;

    [session.wdaProcess, session.forwardWDAProcess, session.forwardMJPEGProcess, session.tunnelProcess]
      .forEach((p) => {
        if (p) try { p.kill('SIGKILL'); } catch { /* ignore */ }
      });

    this.sessions.delete(udid);
    this.wdaSessionIds.delete(udid);
    log.info(`[${udid}] Stream stopped.`);
  }

  public getStreamStatus(udid: string): IOSStreamSession | undefined {
    return this.sessions.get(udid);
  }

  public updateViewerCount(udid: string, delta: number): void {
    const session = this.sessions.get(udid);
    if (session) {
      session.viewerCount = Math.max(0, session.viewerCount + delta);
      session.lastViewerAt = Date.now();
    }
  }

  public async cleanup(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const udid of this.sessions.keys()) {
      await this.stopStream(udid);
    }
  }

  private async killStaleProcesses(udid: string, wdaPort: number, mjpegPort: number): Promise<void> {
    const cmds = [`pkill -9 -f "iproxy.*${udid}"`, `pkill -9 -f "ios runwda.*${udid}"`];
    for (const cmd of cmds) {
      try { await execCmd(cmd); } catch { /* ignore */ }
    }
    for (const port of [wdaPort, mjpegPort]) {
      try {
        const { stdout } = await execCmd(`lsof -ti :${port}`);
        for (const pid of stdout.trim().split('\n')) {
          if (pid) await execCmd(`kill -9 ${pid}`);
        }
      } catch { /* ignore */ }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
