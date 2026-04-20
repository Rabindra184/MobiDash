import type { IDeviceManager } from '../control/DeviceResolver';
import type { WDAClient } from '../wda/WDAClient';

/**
 * Wraps the core IOSDeviceManager to satisfy `IDeviceManager` for ControlRouter.
 * WDA-required operations (tap/swipe/type/press/clipboard/lock/unlock) go
 * through the supplied `WDAClient`. Everything else (app install, page source,
 * logs, listApps, screenshot fallback) delegates to the wrapped core manager.
 *
 * Screenshot + logs are split:
 *  - screenshot → try WDA first, fall back to simctl-backed core manager.
 *  - logs       → always simctl for now (cheap, and WDA's getLogs needs
 *                 `idevicesyslog` which isn't guaranteed on dev hosts).
 *  - shell      → WDA's allow-listed simctl wrapper.
 */
export class WdaBackedIosManager implements IDeviceManager {
  public readonly platform = 'ios';

  constructor(
    private readonly core: IDeviceManager,
    private readonly wda: WDAClient,
    private readonly opts: { isSimulator?: (udid: string) => boolean } = {},
  ) {}

  private isSim(udid: string): boolean {
    return this.opts.isSimulator ? this.opts.isSimulator(udid) : true;
  }

  async tap(udid: string, x: number, y: number): Promise<void> {
    return this.wda.tap(udid, x, y);
  }
  async swipe(
    udid: string,
    x: number,
    y: number,
    endX: number,
    endY: number,
    duration: number,
  ): Promise<void> {
    return this.wda.swipe(udid, x, y, endX, endY, duration);
  }
  async typeText(udid: string, text: string): Promise<void> {
    return this.wda.typeText(udid, text);
  }
  async pressKey(udid: string, key: string | number): Promise<void> {
    return this.wda.pressKey(udid, key);
  }
  async touchAndHold(udid: string, x: number, y: number, duration: number): Promise<void> {
    return this.wda.touchAndHold(udid, x, y, duration);
  }
  async getClipboard(udid: string): Promise<string> {
    return this.wda.getClipboard(udid);
  }
  async setClipboard(udid: string, content: string): Promise<void> {
    return this.wda.setClipboard(udid, content);
  }
  async lock(udid: string): Promise<void> {
    return this.wda.lock(udid);
  }
  async unlock(udid: string): Promise<void> {
    return this.wda.unlock(udid);
  }

  async getScreenshot(udid: string): Promise<string> {
    try {
      const v = await this.wda.getScreenshot(udid);
      if (v) return v;
    } catch {
      /* fall through */
    }
    return this.core.getScreenshot ? this.core.getScreenshot(udid) : '';
  }

  async getLogs(udid: string): Promise<string> {
    return this.wda.getLogs(udid, { isSimulator: this.isSim(udid) });
  }

  async executeShell(udid: string, command: string): Promise<string> {
    return this.wda.executeShell(udid, command, { isSimulator: this.isSim(udid) });
  }

  async installApp(udid: string, appPath: string): Promise<void> {
    return this.core.installApp ? this.core.installApp(udid, appPath) : Promise.resolve();
  }
  async uninstallApp(udid: string, bundleId: string): Promise<void> {
    return this.core.uninstallApp ? this.core.uninstallApp(udid, bundleId) : Promise.resolve();
  }
  async listApps(udid: string): Promise<any[]> {
    return this.core.listApps ? this.core.listApps(udid) : [];
  }
  async getPageSource(udid: string): Promise<string> {
    return this.core.getPageSource ? this.core.getPageSource(udid) : '';
  }
  async getAdditionalDeviceInfo(device: any): Promise<Record<string, any>> {
    return this.core.getAdditionalDeviceInfo ? this.core.getAdditionalDeviceInfo(device) : {};
  }
}
