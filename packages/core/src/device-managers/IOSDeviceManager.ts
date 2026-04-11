import { spawn, ChildProcess } from 'child_process';
import { createLogger } from '../logger';
import { ProcessRegistry } from '../process/ProcessRegistry';
import { DeviceLockManager } from './DeviceLockManager';
import { withDeviceTimeout } from './AndroidDeviceManager';
import type { IDevice } from '../interfaces/IDevice';
import type { IDeviceManager, DeviceTypeToInclude } from '../interfaces/IDeviceManager';
import { Platform, DeviceStatus } from '../enums';

const log = createLogger('IOSDeviceManager');

// ---------------------------------------------------------------------------
// IOSDeviceManager — pragmatic port
// ---------------------------------------------------------------------------
//
// iOS tooling is split across multiple CLIs:
//   - `xcrun simctl` for simulators (discovery, install, logs, screenshots)
//   - `ios` (go-ios) / `tidevice` / appium-ios-device for real devices
//   - WebDriverAgent (HTTP) for input actions, clipboard, lock/unlock
//
// `@xenon/core` cannot depend on `@xenon/node` where WDAClient lives, so this
// manager implements everything that can be done with the OS-level CLIs only.
// Methods that strictly require WDA (tap/swipe/type/press/clipboard/lock/etc.)
// throw an explicit error — callers in `@xenon/node` must reach into WDAClient.
//
// The full legacy plugin had:
//   - IOSDiscoveryService (appium-ios-device)
//   - WDAClient (HTTP wrapper)
//   - IOSStreamService (iproxy + ffmpeg lifecycle)
//   - DeviceStoreFactory / Prisma
// None of those are in scope here — this manager's job is discovery,
// app management, logs, screenshots, and health checks only.
// ---------------------------------------------------------------------------

export type SpawnFn = (command: string, args: readonly string[]) => ChildProcess;

export interface IOSDeviceManagerOptions {
  /** Injectable spawn function for tests. */
  spawnFn?: SpawnFn;
  /** Optional shared DeviceLockManager; new one created by default. */
  deviceLockManager?: DeviceLockManager;
  /** Per-device info-enrichment timeout, in ms. Defaults to 10s. */
  discoveryTimeoutMs?: number;
}

const WDA_REQUIRED_MESSAGE =
  'iOS touch/input actions require WDAClient (from @xenon/node) — not supported in @xenon/core';

export class IOSDeviceManager implements IDeviceManager {
  public readonly platform = 'ios' as const;

  private readonly spawnFn: SpawnFn;
  private readonly lockManager: DeviceLockManager;
  private readonly discoveryTimeoutMs: number;

  constructor(
    private readonly processRegistry: ProcessRegistry,
    opts: IOSDeviceManagerOptions = {},
  ) {
    this.spawnFn = opts.spawnFn ?? (spawn as unknown as SpawnFn);
    this.lockManager = opts.deviceLockManager ?? new DeviceLockManager();
    this.discoveryTimeoutMs = opts.discoveryTimeoutMs ?? 10_000;
  }

  /**
   * Kill every child process this manager has spawned. Called by plugin
   * lifecycle on shutdown/crash so go-ios, iproxy, ffmpeg, WDA wrappers,
   * etc. do not leak as zombies.
   */
  shutdown(): void {
    log.debug(`shutdown() — killing ${this.processRegistry.size()} tracked iOS child processes`);
    this.processRegistry.killAll();
  }

  // ─── Discovery ─────────────────────────────────────────────────────────

  async getDevices(
    _deviceTypes?: { androidDeviceType: DeviceTypeToInclude; iosDeviceType: DeviceTypeToInclude },
    existingDeviceDetails: IDevice[] = [],
  ): Promise<IDevice[]> {
    try {
      const simulators = await this.listSimulators();
      // Real devices via `ios list` — best-effort, fail silently.
      const realDevices = await this.listRealDevices().catch(() => [] as IDevice[]);
      const all = [...simulators, ...realDevices];
      const enriched = await Promise.all(
        all.map((d) =>
          withDeviceTimeout(this.enrichDevice(d, existingDeviceDetails), this.discoveryTimeoutMs),
        ),
      );
      return enriched.filter((d): d is IDevice => d !== undefined);
    } catch (err: any) {
      log.warn(`iOS device discovery failed: ${err?.message ?? err}`);
      return [];
    }
  }

  private async listSimulators(): Promise<IDevice[]> {
    try {
      const json = await this.runCommand('xcrun', ['simctl', 'list', 'devices', '--json']);
      const parsed = JSON.parse(json);
      const out: IDevice[] = [];
      const devices = parsed?.devices ?? {};
      for (const runtime of Object.keys(devices)) {
        const version = this.extractIOSVersion(runtime);
        for (const dev of devices[runtime]) {
          if (dev?.isAvailable === false) continue;
          if (!dev?.udid) continue;
          out.push({
            id: dev.udid,
            udid: dev.udid,
            nodeId: 'local',
            platform: Platform.IOS,
            version,
            name: dev.name ?? dev.udid,
            status: DeviceStatus.FREE,
            lastUsedAt: null,
          });
        }
      }
      return out;
    } catch (err: any) {
      log.debug(`listSimulators failed: ${err?.message ?? err}`);
      return [];
    }
  }

  private async listRealDevices(): Promise<IDevice[]> {
    try {
      const out = await this.runCommand('ios', ['list']);
      const udids = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('['));
      return udids.map((udid) => ({
        id: udid,
        udid,
        nodeId: 'local',
        platform: Platform.IOS,
        version: '',
        name: udid,
        status: DeviceStatus.FREE,
        lastUsedAt: null,
      }));
    } catch {
      return [];
    }
  }

  private async enrichDevice(device: IDevice, existing: IDevice[]): Promise<IDevice> {
    const prior = existing.find((d) => d.udid === device.udid);
    return {
      ...device,
      status: prior?.status ?? device.status,
      lastUsedAt: prior?.lastUsedAt ?? null,
    };
  }

  private extractIOSVersion(runtime: string): string {
    const match = runtime.match(/iOS-(\d+)-(\d+)/);
    return match ? `${match[1]}.${match[2]}` : '';
  }

  // ─── App management ────────────────────────────────────────────────────

  async installApp(udid: string, appPath: string): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runCommand('xcrun', ['simctl', 'install', udid, appPath]);
    });
  }

  async uninstallApp(udid: string, bundleId: string): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runCommand('xcrun', ['simctl', 'uninstall', udid, bundleId]);
    });
  }

  async listApps(udid: string): Promise<string[]> {
    try {
      const out = await this.runCommand('xcrun', ['simctl', 'listapps', udid]);
      // simctl listapps emits a plist-ish dump; extract bundle IDs (`com.*`) best-effort.
      return out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.startsWith('com.'))
        .map((l) => l.replace(/["=;]/g, '').trim());
    } catch {
      return [];
    }
  }

  // ─── Device state ──────────────────────────────────────────────────────

  async getScreenshot(udid: string): Promise<string> {
    return this.lockManager.acquire(udid, async () => {
      const buf = await this.runCommandBinary('xcrun', [
        'simctl', 'io', udid, 'screenshot', '-',
      ]);
      return buf.toString('base64');
    });
  }

  async getLogs(udid: string): Promise<string> {
    try {
      return await this.runCommand('xcrun', [
        'simctl', 'spawn', udid, 'log', 'show', '--last', '5m',
      ]);
    } catch {
      return '';
    }
  }

  async getPageSource(_udid: string): Promise<string> {
    // Page source requires WDA — not available in @xenon/core.
    return '';
  }

  // ─── Health ────────────────────────────────────────────────────────────

  async getAdditionalDeviceInfo(device: IDevice): Promise<Partial<IDevice>> {
    return { name: device.name };
  }

  async checkHealth(device: IDevice): Promise<Partial<IDevice> & Record<string, unknown>> {
    try {
      await this.runCommand('xcrun', ['simctl', 'bootstatus', device.udid, '-b']);
      return { healthStatus: 'healthy' };
    } catch {
      return { healthStatus: 'unreachable' };
    }
  }

  async recoverHealth(_device: IDevice): Promise<boolean> {
    return false;
  }

  async readyForSession(device: IDevice): Promise<boolean> {
    const h = await this.checkHealth(device);
    return (h as { healthStatus?: string }).healthStatus === 'healthy';
  }

  // ─── Interactions requiring WDA (not supported at this layer) ──────────

  async tap(_udid: string, _x: number, _y: number): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async swipe(
    _udid: string,
    _x: number,
    _y: number,
    _endX: number,
    _endY: number,
    _duration: number,
  ): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async typeText(_udid: string, _text: string): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async pressKey(_udid: string, _keyCode: string | number): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async touchAndHold(
    _udid: string,
    _x: number,
    _y: number,
    _duration: number,
  ): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async getClipboard(_udid: string): Promise<string> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async setClipboard(_udid: string, _content: string): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async lock(_udid: string): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async unlock(_udid: string): Promise<void> {
    throw new Error(WDA_REQUIRED_MESSAGE);
  }

  async executeShell(_udid: string, _command: string): Promise<string> {
    throw new Error(
      'iOS shell execution not supported from @xenon/core — use WDA or simctl directly',
    );
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  /** Run a command and return stdout as a UTF-8 string. */
  private runCommand(cmd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const procId = `${cmd}-${args.join('_')}-${Date.now()}-${Math.random()}`;
      let proc: ChildProcess;
      try {
        proc = this.spawnFn(cmd, args);
      } catch (err) {
        reject(err);
        return;
      }
      this.processRegistry.register(procId, proc);

      let stdout = '';
      let stderr = '';
      proc.stdout?.on('data', (d: Buffer | string) => {
        stdout += d.toString();
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderr += d.toString();
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0 || code === null) {
          resolve(stdout);
        } else {
          reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}: ${stderr}`));
        }
      });
    });
  }

  /** Run a command and return binary stdout (e.g. screenshots). */
  private runCommandBinary(cmd: string, args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const procId = `${cmd}-bin-${args.join('_')}-${Date.now()}-${Math.random()}`;
      let proc: ChildProcess;
      try {
        proc = this.spawnFn(cmd, args);
      } catch (err) {
        reject(err);
        return;
      }
      this.processRegistry.register(procId, proc);

      const chunks: Buffer[] = [];
      proc.stdout?.on('data', (d: Buffer | string) => {
        chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
      });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0 || code === null) {
          resolve(Buffer.concat(chunks));
        } else {
          reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
        }
      });
    });
  }
}

export default IOSDeviceManager;
