import { IDevice } from './IDevice';

export type DeviceTypeToInclude = 'both' | 'real' | 'simulated';

/**
 * IDeviceManager defines the contract for platform-specific device managers
 * (e.g. AndroidDeviceManager, IOSDeviceManager).
 *
 * Deviation notes:
 * 1. `getDevices` params are optional so callers can use `async () => []` shorthand.
 * 2. `checkHealth` return type is widened to `Promise<Partial<IDevice> & Record<string, unknown>>`
 *    to accommodate extra fields (e.g. `healthStatus`) that are not part of IDevice proper,
 *    without adding those fields to IDevice (which is Task 4 scope).
 */
export interface IDeviceManager {
  // ─── Discovery (REQUIRED) ───
  getDevices(
    deviceTypes?: {
      androidDeviceType: DeviceTypeToInclude;
      iosDeviceType: DeviceTypeToInclude;
    },
    existingDeviceDetails?: Array<IDevice>,
  ): Promise<IDevice[]>;

  // ─── Touch Interactions ───
  tap?(udid: string, x: number, y: number): Promise<void>;
  swipe?(
    udid: string,
    x: number,
    y: number,
    endX: number,
    endY: number,
    duration: number,
  ): Promise<void>;
  typeText?(udid: string, text: string): Promise<void>;
  pressKey?(udid: string, keyCode: string | number): Promise<void>;
  touchAndHold?(udid: string, x: number, y: number, duration: number): Promise<void>;

  // ─── App Management ───
  installApp?(udid: string, appPath: string): Promise<void>;
  uninstallApp?(udid: string, bundleId: string): Promise<void>;
  listApps?(udid: string): Promise<string[]>;

  // ─── Device State ───
  getScreenshot?(udid: string): Promise<string>;
  getClipboard?(udid: string): Promise<string>;
  setClipboard?(udid: string, content: string): Promise<void>;
  lock?(udid: string): Promise<void>;
  unlock?(udid: string): Promise<void>;
  getLogs?(udid: string): Promise<string>;
  getPageSource?(udid: string): Promise<string>;
  executeShell?(udid: string, command: string): Promise<string>;

  // ─── Health ───
  getAdditionalDeviceInfo?(device: IDevice): Promise<Partial<IDevice>>;
  /**
   * Widened return type: `Partial<IDevice> & Record<string, unknown>` allows
   * implementations to return health-specific fields (e.g. `healthStatus`)
   * beyond the core IDevice shape without modifying Task 4's IDevice interface.
   */
  checkHealth?(device: IDevice): Promise<Partial<IDevice> & Record<string, unknown>>;
  recoverHealth?(device: IDevice): Promise<boolean>;
  readyForSession?(device: IDevice): Promise<boolean>;
}
