import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { createLogger } from '../logger';
import { ProcessRegistry } from '../process/ProcessRegistry';
import { DeviceLockManager } from './DeviceLockManager';
import type { IDevice } from '../interfaces/IDevice';
import type { IDeviceManager, DeviceTypeToInclude } from '../interfaces/IDeviceManager';
import { Platform, DeviceStatus } from '../enums';

const log = createLogger('AndroidDeviceManager');

// ---------------------------------------------------------------------------
// withDeviceTimeout
// ---------------------------------------------------------------------------
/**
 * Wraps a device-info promise with a timeout.
 *
 * Returns `undefined` if the underlying promise either:
 *   - takes longer than `timeoutMs` to settle, or
 *   - rejects with any error.
 *
 * This prevents one slow/hanging device from stalling the entire discovery
 * cycle (`Promise.all` otherwise blocks on the slowest member). Callers
 * should filter out `undefined` results and move on.
 */
export async function withDeviceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | undefined> {
  return Promise.race([
    promise.catch(() => undefined as undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
  ]);
}

// ---------------------------------------------------------------------------
// Options & defaults
// ---------------------------------------------------------------------------

/**
 * Signature for a `spawn`-like function. Injectable for tests so that adb
 * invocations can be stubbed without monkey-patching `child_process`.
 */
export type SpawnFn = (command: string, args: readonly string[]) => ChildProcess;

export interface AndroidDeviceManagerOptions {
  processRegistry?: ProcessRegistry;
  deviceLockManager?: DeviceLockManager;
  /** Per-device info-enrichment timeout, in ms. Defaults to 10s. */
  discoveryTimeoutMs?: number;
  /** First-word allowlist for `executeShell`. Defaults to a safe set. */
  shellAllowlist?: string[];
  /** Injectable spawn function for tests. */
  spawnFn?: SpawnFn;
}

/**
 * Default allowlist for `executeShell`. First word of the command must match.
 *
 * Default-deny — commands NOT in this set are rejected at the manager layer.
 */
const DEFAULT_SHELL_ALLOWLIST: readonly string[] = [
  'getprop',
  'dumpsys',
  'pm',
  'am',
  'input',
  'settings',
  'service',
  'logcat',
  'ls',
  'cat',
  'df',
  'ps',
  'top',
];

// ---------------------------------------------------------------------------
// AndroidDeviceManager — pragmatic port
// ---------------------------------------------------------------------------
//
// Stubbed / explicitly excluded vs. the legacy plugin AndroidDeviceManager:
//
//   - NodeDevices hub-node forwarding   (TODO: port when hub-node tasks land)
//   - Cloud device provider delegation  (TODO: port when cloud tasks land)
//   - ChromeDriverManager auto-download (TODO: port when appium driver glue lands)
//   - AndroidStreamService wiring       (TODO: port when streaming tasks land)
//   - adbkit Tracker live events        (TODO: replaced with polling in DeviceWatcher)
//   - Emulator lifecycle (start/create) (TODO: port when emulator tasks land)
//   - PluginContext / IPluginArgs       (replaced with AndroidDeviceManagerOptions)
//   - abortControl / cancelAbort        (TODO: port when SessionLifecycle tasks land)
//
// ---------------------------------------------------------------------------

export class AndroidDeviceManager extends EventEmitter implements IDeviceManager {
  public readonly platform = 'android' as const;

  private readonly processRegistry: ProcessRegistry;
  private readonly lockManager: DeviceLockManager;
  private readonly discoveryTimeoutMs: number;
  private readonly shellAllowlist: Set<string>;
  private readonly spawnFn: SpawnFn;

  constructor(opts: AndroidDeviceManagerOptions = {}) {
    super();
    this.processRegistry    = opts.processRegistry ?? new ProcessRegistry();
    this.lockManager        = opts.deviceLockManager ?? new DeviceLockManager();
    this.discoveryTimeoutMs = opts.discoveryTimeoutMs ?? 10_000;
    this.shellAllowlist     = new Set(opts.shellAllowlist ?? DEFAULT_SHELL_ALLOWLIST);
    this.spawnFn            = opts.spawnFn ?? (spawn as SpawnFn);
  }

  // ─── Discovery ─────────────────────────────────────────────────────────

  async getDevices(
    _deviceTypes?: { androidDeviceType: DeviceTypeToInclude; iosDeviceType: DeviceTypeToInclude },
    existingDeviceDetails: IDevice[] = [],
  ): Promise<IDevice[]> {
    try {
      const udids = await this.listConnectedUdids();

      const promises = udids.map((udid) =>
        withDeviceTimeout(
          this.buildDeviceRecord(udid, existingDeviceDetails),
          this.discoveryTimeoutMs,
        ),
      );
      const results = await Promise.all(promises);
      return results.filter((d): d is IDevice => d !== undefined);
    } catch (err: any) {
      log.warn(`Android device discovery failed: ${err?.message ?? err}`);
      return [];
    }
  }

  private async listConnectedUdids(): Promise<string[]> {
    // Preferred path: appium-adb (if installed & resolvable). Fall back to CLI.
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('appium-adb');
      const ADB = mod?.ADB ?? mod?.default?.ADB;
      if (ADB && typeof ADB.createADB === 'function') {
        const adb = await ADB.createADB();
        const devices = await adb.getConnectedDevices();
        return (devices ?? [])
          .map((d: any) => d?.udid)
          .filter((u: any): u is string => typeof u === 'string' && u.length > 0);
      }
    } catch {
      // Fall through to CLI.
    }
    return this.listUdidsViaCLI();
  }

  private async listUdidsViaCLI(): Promise<string[]> {
    const stdout = await this.runAdb(['devices']);
    return stdout
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.endsWith('\tdevice'))
      .map((line) => line.split('\t')[0]);
  }

  private async buildDeviceRecord(udid: string, existing: IDevice[]): Promise<IDevice> {
    const prior = existing.find((d) => d.udid === udid);
    const model = await this.getProp(udid, 'ro.product.model').catch(() => 'unknown');
    const sdk   = await this.getProp(udid, 'ro.build.version.sdk').catch(() => '0');
    return {
      id:         prior?.id ?? udid,
      udid,
      nodeId:     prior?.nodeId ?? 'local',
      platform:   Platform.ANDROID,
      version:    sdk,
      name:       prior?.name ?? model,
      status:     prior?.status ?? DeviceStatus.FREE,
      lastUsedAt: prior?.lastUsedAt ?? null,
    };
  }

  private async getProp(udid: string, prop: string): Promise<string> {
    const out = await this.runAdb(['-s', udid, 'shell', 'getprop', prop]);
    return out.trim();
  }

  // ─── Touch interactions ────────────────────────────────────────────────

  async tap(udid: string, x: number, y: number): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runAdb(['-s', udid, 'shell', 'input', 'tap', String(x), String(y)]);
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
    await this.lockManager.acquire(udid, async () => {
      await this.runAdb([
        '-s', udid, 'shell', 'input', 'swipe',
        String(x), String(y), String(endX), String(endY), String(duration),
      ]);
    });
  }

  async typeText(udid: string, text: string): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      // adb `input text` uses %s for spaces and expects shell-safe quoting.
      const escaped = text.replace(/ /g, '%s').replace(/'/g, "\\'");
      await this.runAdb(['-s', udid, 'shell', 'input', 'text', escaped]);
    });
  }

  async pressKey(udid: string, keyCode: string | number): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runAdb(['-s', udid, 'shell', 'input', 'keyevent', String(keyCode)]);
    });
  }

  async touchAndHold(udid: string, x: number, y: number, duration: number): Promise<void> {
    // Android lacks a native touch-and-hold; simulate via zero-distance swipe.
    return this.swipe(udid, x, y, x, y, duration);
  }

  // ─── App management ────────────────────────────────────────────────────

  async installApp(udid: string, appPath: string): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runAdb(['-s', udid, 'install', '-r', appPath]);
    });
  }

  async uninstallApp(udid: string, bundleId: string): Promise<void> {
    await this.lockManager.acquire(udid, async () => {
      await this.runAdb(['-s', udid, 'uninstall', bundleId]);
    });
  }

  async listApps(udid: string): Promise<string[]> {
    const out = await this.runAdb(['-s', udid, 'shell', 'pm', 'list', 'packages']);
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('package:'))
      .map((line) => line.replace(/^package:/, ''));
  }

  // ─── Device state ──────────────────────────────────────────────────────

  async getScreenshot(udid: string): Promise<string> {
    return this.lockManager.acquire(udid, async () => {
      const buf = await this.runAdbBinary(['-s', udid, 'exec-out', 'screencap', '-p']);
      return buf.toString('base64');
    });
  }

  async getClipboard(udid: string): Promise<string> {
    const out = await this
      .runAdb(['-s', udid, 'shell', 'cmd', 'clipboard', 'get-primary'])
      .catch(() => '');
    return out.trim();
  }

  async setClipboard(udid: string, content: string): Promise<void> {
    await this.runAdb(['-s', udid, 'shell', 'cmd', 'clipboard', 'set-primary', content]);
  }

  async lock(udid: string): Promise<void> {
    // KEYCODE_POWER
    await this.runAdb(['-s', udid, 'shell', 'input', 'keyevent', '26']);
  }

  async unlock(udid: string): Promise<void> {
    // KEYCODE_MENU (best-effort; real unlock may require additional steps)
    await this.runAdb(['-s', udid, 'shell', 'input', 'keyevent', '82']);
  }

  async getLogs(udid: string): Promise<string> {
    return this.runAdb(['-s', udid, 'logcat', '-d', '-T', '500']);
  }

  async getPageSource(udid: string): Promise<string> {
    try {
      await this.runAdb([
        '-s', udid, 'shell', 'uiautomator', 'dump', '/sdcard/xenon-dump.xml',
      ]);
      return await this.runAdb(['-s', udid, 'shell', 'cat', '/sdcard/xenon-dump.xml']);
    } catch {
      return '';
    }
  }

  async executeShell(udid: string, command: string): Promise<string> {
    const trimmed = command.trim();
    if (!trimmed) {
      throw new Error('executeShell: empty command');
    }
    const parts = trimmed.split(/\s+/);
    const firstWord = parts[0];
    if (!this.shellAllowlist.has(firstWord)) {
      throw new Error(`Shell command "${firstWord}" is not in the allowlist`);
    }
    return this.runAdb(['-s', udid, 'shell', ...parts]);
  }

  // ─── Health ────────────────────────────────────────────────────────────

  async getAdditionalDeviceInfo(device: IDevice): Promise<Partial<IDevice>> {
    const model        = await this.getProp(device.udid, 'ro.product.model').catch(() => device.name);
    const manufacturer = await this.getProp(device.udid, 'ro.product.manufacturer').catch(() => '');
    return { name: manufacturer ? `${manufacturer} ${model}` : model };
  }

  async checkHealth(device: IDevice): Promise<Partial<IDevice> & Record<string, unknown>> {
    try {
      const booted = await this.getProp(device.udid, 'sys.boot_completed');
      return { healthStatus: booted.trim() === '1' ? 'healthy' : 'booting' };
    } catch {
      return { healthStatus: 'unreachable' };
    }
  }

  async recoverHealth(_device: IDevice): Promise<boolean> {
    // TODO(port): implement reconnection flow. Legacy plugin relied on adbkit
    // events + ADB.reset() — not ported yet.
    return false;
  }

  async readyForSession(device: IDevice): Promise<boolean> {
    const health = await this.checkHealth(device);
    return (health as { healthStatus?: string }).healthStatus === 'healthy';
  }

  // ─── Lifecycle (backward-compat with skeleton) ─────────────────────────

  /**
   * No-op: device discovery is on-demand via `getDevices()`. The legacy
   * plugin subscribed to adbkit Tracker events here; polling is used instead.
   */
  async startDeviceDiscovery(): Promise<void> {
    log.debug('startDeviceDiscovery() is a no-op; discovery is poll-driven.');
  }

  stopDeviceDiscovery(): void {
    this.processRegistry.killAll();
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  /** Run adb with the given args and return stdout as a UTF-8 string. */
  private runAdb(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const procId = `adb-${args.join('_')}-${Date.now()}-${Math.random()}`;
      let proc: ChildProcess;
      try {
        proc = this.spawnFn('adb', args);
      } catch (err) {
        reject(err);
        return;
      }
      this.processRegistry.register(procId, proc);

      let stdout = '';
      let stderr = '';
      proc.stdout?.on('data', (d: Buffer | string) => { stdout += d.toString(); });
      proc.stderr?.on('data', (d: Buffer | string) => { stderr += d.toString(); });
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0 || code === null) {
          resolve(stdout);
        } else {
          reject(new Error(`adb ${args.join(' ')} exited with code ${code}: ${stderr}`));
        }
      });
    });
  }

  /** Run adb and return binary stdout (e.g. for `exec-out screencap -p`). */
  private runAdbBinary(args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const procId = `adb-bin-${args.join('_')}-${Date.now()}-${Math.random()}`;
      let proc: ChildProcess;
      try {
        proc = this.spawnFn('adb', args);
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
          reject(new Error(`adb ${args.join(' ')} exited with code ${code}`));
        }
      });
    });
  }
}

export default AndroidDeviceManager;
