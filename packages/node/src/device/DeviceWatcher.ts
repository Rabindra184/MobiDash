import { EventEmitter } from 'events';
import { createLogger } from '@xenon/core';
import { AndroidDeviceManager } from '@xenon/core';
import { IOSDeviceManager } from '@xenon/core';
import { ProcessRegistry } from '@xenon/core';
import type { DeviceInfo } from '@xenon/core';

const log = createLogger('DeviceWatcher');

export class DeviceWatcher extends EventEmitter {
  private readonly processRegistry = new ProcessRegistry();
  private readonly androidMgr: AndroidDeviceManager;
  private readonly iosMgr: IOSDeviceManager;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastSnapshot: DeviceInfo[] = [];

  constructor() {
    super();
    this.androidMgr = new AndroidDeviceManager();
    this.iosMgr = new IOSDeviceManager(this.processRegistry);
  }

  start(intervalMs = 10_000): void {
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), intervalMs);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.iosMgr.shutdown();
    this.processRegistry.killAll();
  }

  getDevices(): DeviceInfo[] {
    return this.lastSnapshot;
  }

  getAndroidManager(): AndroidDeviceManager {
    return this.androidMgr;
  }

  getIosManager(): IOSDeviceManager {
    return this.iosMgr;
  }

  private async poll(): Promise<void> {
    try {
      const [android, ios] = await Promise.all([
        this.androidMgr.getDevices().catch(() => []),
        this.iosMgr.getDevices().catch(() => []),
      ]);

      const devices: DeviceInfo[] = [
        ...android.map((d: any) => ({
          udid: d.udid,
          platform: 'ANDROID' as const,
          version: d.sdk ?? d.version ?? '',
          name: d.model ?? d.udid,
          status: 'FREE' as const,
        })),
        ...ios.map((d: any) => ({
          udid: d.udid,
          platform: 'IOS' as const,
          version: d.version ?? '',
          name: d.name ?? d.udid,
          status: 'FREE' as const,
        })),
      ];

      this.lastSnapshot = devices;
      this.emit('update', devices);
    } catch (err: any) {
      log.error(`Device discovery error: ${err.message}`);
    }
  }
}
