import type { IDevice } from '../interfaces/IDevice';
import { createLogger } from '../logger';
// ProcessRegistry is imported for future use when the full port lands (Task 14+).
// Keeping the reference here documents the intended dependency edge.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { ProcessRegistry } from '../process/ProcessRegistry';

const log = createLogger('AndroidDeviceManager');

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
// AndroidDeviceManager — skeleton port
// ---------------------------------------------------------------------------
//
// The original plugin's AndroidDeviceManager (~1254 lines in
// `xenon/src/device-managers/AndroidDeviceManager.ts`) is deeply entangled
// with modules that do not yet exist in `@xenon/core`:
//
//   - `PluginContext`, `IPluginArgs`              — not ported yet
//   - `IDeviceManager` interface                   — Task 15
//   - `DeviceLockManager` (android/DeviceLockManager) — Task 14
//   - `DeviceStoreFactory`, data-service           — Task 10 (Prisma)
//   - TypeDI `@Service()` / `Container.get(...)`   — removed in Task 16
//   - `NodeDevices`, `ChromeDriverManager`,
//     `AndroidStreamService`, cloud `Devices`      — not yet ported
//
// A full port in a single task would require inventing significant portions
// of Tasks 10 / 14 / 15 / 16 up front, which violates the plan sequencing.
// Per the Task 7 spec's pragmatic-option clause, we ship the
// `withDeviceTimeout` utility (the actual bug fix) plus a minimal skeleton
// class now. The full behavior will be ported in a follow-up once the
// dependency tasks land.
//
// TODO(Task 14): wire DeviceLockManager for per-device acquire/release.
// TODO(Task 15): `implements IDeviceManager` once the interface exists.
// TODO(Task 16): inject dependencies via the new Container replacement.
// TODO(Task 10): connect to PrismaStore for persisted device state.
// TODO(port):    port fetchAndroidDevices / getConnectedDevices / track*
//                from the original plugin AndroidDeviceManager.ts, applying
//                the `withDeviceTimeout` wrapper at the
//                `Promise.all(deviceProcessingPromises)` site
//                (see original file lines ~127-183).
// ---------------------------------------------------------------------------

// TODO(Task 16): replace with real PluginArgs type once schema is ported.
export type AndroidDeviceManagerOptions = {
  /** How long (ms) to wait for a single device's info query before giving up. */
  discoveryTimeoutMs?: number;
};

export class AndroidDeviceManager /* TODO(Task 15): implements IDeviceManager */ {
  private readonly discoveryTimeoutMs: number;

  constructor(options: AndroidDeviceManagerOptions = {}) {
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? 10_000;
  }

  /**
   * Skeleton entry point for device discovery.
   *
   * The full implementation will be ported from the legacy plugin once
   * Tasks 10/14/15/16 land. The intended shape is:
   *
   *   const deviceProcessingPromises: Promise<IDevice | undefined>[] = [...];
   *   const processed = await Promise.all(
   *     deviceProcessingPromises.map((p) => withDeviceTimeout(p, this.discoveryTimeoutMs)),
   *   );
   *   return processed.filter((d): d is IDevice => d !== undefined);
   */
  async getDevices(): Promise<IDevice[]> {
    log.debug(
      `getDevices() called on skeleton AndroidDeviceManager (timeout=${this.discoveryTimeoutMs}ms); full port pending Tasks 10/14/15/16`,
    );
    // TODO(port): return real discovered devices.
    return [];
  }

  /**
   * Skeleton start hook — the real implementation subscribes to adbkit
   * trackers for live device add/remove events.
   */
  async startDeviceDiscovery(): Promise<void> {
    log.debug('startDeviceDiscovery() called on skeleton AndroidDeviceManager; no-op until full port.');
    // TODO(port): start adbkit tracker + remote trackers.
  }

  /**
   * Skeleton stop hook.
   */
  async stopDeviceDiscovery(): Promise<void> {
    log.debug('stopDeviceDiscovery() called on skeleton AndroidDeviceManager; no-op until full port.');
    // TODO(port): tear down trackers, abort controllers.
  }
}

export default AndroidDeviceManager;
