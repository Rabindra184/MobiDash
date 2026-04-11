import { createLogger } from '@xenon/core';

const log = createLogger('DeviceResolver');

export interface IDeviceManager {
  platform: string;
  tap?(udid: string, x: number, y: number): Promise<void>;
  swipe?(udid: string, x: number, y: number, endX: number, endY: number, duration: number): Promise<void>;
  typeText?(udid: string, text: string): Promise<void>;
  pressKey?(udid: string, keyCode: string | number): Promise<void>;
  getScreenshot?(udid: string): Promise<string>;
  getClipboard?(udid: string): Promise<string>;
  setClipboard?(udid: string, content: string): Promise<void>;
  touchAndHold?(udid: string, x: number, y: number, duration: number): Promise<void>;
  lock?(udid: string): Promise<void>;
  unlock?(udid: string): Promise<void>;
  installApp?(udid: string, appPath: string): Promise<void>;
  uninstallApp?(udid: string, bundleId: string): Promise<void>;
  listApps?(udid: string): Promise<any[]>;
  getLogs?(udid: string): Promise<string>;
  executeShell?(udid: string, command: string): Promise<string>;
  getPageSource?(udid: string): Promise<string>;
  getAdditionalDeviceInfo?(device: any): Promise<Record<string, any>>;
}

export interface DeviceInfo {
  udid: string;
  platform: string;
  host?: string;
  busy?: boolean;
  session_id?: string;
  wdaLocalPort?: number;
  mjpegServerPort?: number;
  screenWidth?: number;
  screenHeight?: number;
  ip?: string;
  [key: string]: any;
}

export interface ResolvedDevice {
  device: DeviceInfo;
  manager: IDeviceManager | null;
}

export interface IDeviceStore {
  findDevice(query: { udid: string }): Promise<DeviceInfo | null>;
  updateDevice(udid: string, host: string | undefined, data: Record<string, any>): Promise<void>;
}

export class DeviceResolver {
  constructor(
    private deviceStore: IDeviceStore,
    private managers: IDeviceManager[],
  ) {}

  async resolve(udid: string): Promise<ResolvedDevice | null> {
    const device = await this.deviceStore.findDevice({ udid });
    if (!device) {
      log.debug(`Device ${udid} not found in store`);
      return null;
    }

    const manager = this.getManagerForPlatform(device.platform);
    return { device, manager };
  }

  private getManagerForPlatform(platform: string): IDeviceManager | null {
    return (
      this.managers.find((m) => {
        if (platform === 'android' && m.platform === 'android') return true;
        if ((platform === 'ios' || platform === 'tvos') && m.platform === 'ios') return true;
        return false;
      }) || null
    );
  }
}
