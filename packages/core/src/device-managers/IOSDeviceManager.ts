import { spawn, type ChildProcess } from 'child_process';
import type { IDevice } from '../interfaces/IDevice';
import { createLogger } from '../logger';
import { ProcessRegistry } from '../process/ProcessRegistry';

const log = createLogger('IOSDeviceManager');

// ---------------------------------------------------------------------------
// IOSDeviceManager — skeleton port with ProcessRegistry integration
// ---------------------------------------------------------------------------
//
// The original plugin's IOSDeviceManager
// (`xenon/src/device-managers/IOSDeviceManager.ts`, ~330 lines) delegates
// heavy lifting to several collaborators that do not yet exist in
// `@xenon/core`:
//
//   - `IOSDiscoveryService`      — wraps appium-ios-device / go-ios / simctl
//   - `WDAClient`                — WebDriverAgent HTTP wrapper
//   - `IOSStreamService`         — video stream + iproxy process manager
//   - `DeviceStoreFactory`       — Task 10 (Prisma)
//   - `PluginContext` / `IPluginArgs` — not ported yet
//   - TypeDI `@Service()` / `Container.get(...)` — removed in Task 16
//
// The critical bug this task fixes is that the legacy manager spawns child
// processes (go-ios, iproxy, WDA wrappers, ffmpeg, etc.) without tracking
// them — they leak as zombies on plugin shutdown or crash. We fix that here
// by accepting a `ProcessRegistry` and exposing a `shutdown()` that kills
// every registered process. The `trackSpawn` helper is the single choke
// point every future spawn site must flow through.
//
// Per the pragmatic-skeleton clause shared with Task 7 (AndroidDeviceManager),
// discovery / WDA / stream logic is stubbed until its dependency tasks land.
//
// TODO(Task 10): wire DeviceStoreFactory / Prisma for persisted device state.
// TODO(Task 14): integrate DeviceLockManager for per-device acquire/release.
// TODO(Task 15): `implements IDeviceManager` once the interface exists.
// TODO(Task 16): replace ad-hoc constructor wiring with the new Container.
// TODO(port):    port IOSDiscoveryService, WDAClient, IOSStreamService, and
//                re-enable getDevices / checkHealth / recoverHealth / etc.,
//                routing every spawned ChildProcess through `trackSpawn`.
// ---------------------------------------------------------------------------

// TODO(Task 16): replace with real PluginArgs type once schema is ported.
export type IOSDeviceManagerOptions = {
  /** How long (ms) to wait for a single device's info query before giving up. */
  discoveryTimeoutMs?: number;
};

export class IOSDeviceManager /* TODO(Task 15): implements IDeviceManager */ {
  private readonly discoveryTimeoutMs: number;

  constructor(
    private readonly processRegistry: ProcessRegistry,
    options: IOSDeviceManagerOptions = {},
  ) {
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? 10_000;
  }

  /**
   * Kill every child process this manager has spawned. Called by the plugin
   * lifecycle on shutdown / crash so go-ios, iproxy, ffmpeg, WDA wrappers,
   * etc. do not leak as zombies.
   */
  shutdown(): void {
    log.debug(`shutdown() — killing ${this.processRegistry.size()} tracked iOS child processes`);
    this.processRegistry.killAll();
  }

  /**
   * Central choke point for spawning iOS-side child processes. Every future
   * spawn site (go-ios, iproxy, WDA, ffmpeg, tidevice, ...) must route
   * through this helper so the process is registered and guaranteed to be
   * cleaned up on shutdown.
   *
   * Example (post-port):
   *
   *   const proc = this.trackSpawn(
   *     `ios-goios-${udid}`,
   *     spawn('ios', ['forward', '8100', '8100', '--udid', udid]),
   *   );
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-private-class-members
  private trackSpawn(id: string, proc: ChildProcess): ChildProcess {
    this.processRegistry.register(id, proc);
    return proc;
  }

  /**
   * Skeleton discovery entry point. Full implementation will be ported
   * from IOSDiscoveryService once its upstream deps (appium-ios-device,
   * go-ios, simctl wrappers) are available in the new monorepo.
   */
  async getDevices(): Promise<IDevice[]> {
    log.debug(
      `getDevices() called on skeleton IOSDeviceManager (timeout=${this.discoveryTimeoutMs}ms); full port pending`,
    );
    // TODO(port): return real discovered iOS devices (real + simulators).
    return [];
  }

  /**
   * Skeleton start hook — the real implementation subscribes to
   * appium-ios-device listeners for live attach/detach events.
   */
  async startDeviceDiscovery(): Promise<void> {
    log.debug('startDeviceDiscovery() called on skeleton IOSDeviceManager; no-op until full port.');
    // TODO(port): start appium-ios-device listeners + simctl polling.
  }

  /**
   * Skeleton stop hook. Note: process teardown is handled separately by
   * `shutdown()` so callers can stop discovery without killing live
   * sessions, or kill processes without waiting on discovery teardown.
   */
  async stopDeviceDiscovery(): Promise<void> {
    log.debug('stopDeviceDiscovery() called on skeleton IOSDeviceManager; no-op until full port.');
    // TODO(port): tear down listeners, abort polling timers.
  }

  // Marker reference so `spawn` import isn't pruned before the port lands.
  // Removing this line will break nothing today, but keeps the intended
  // dependency edge visible to reviewers.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private static readonly _spawnRef = spawn;
}

export default IOSDeviceManager;
