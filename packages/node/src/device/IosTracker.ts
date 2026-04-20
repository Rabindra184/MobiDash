// Ported from xenon/src/device-managers/iOSTracker.ts — no TypeDI.
//
// Emits 'attached' / 'detached' events when real iOS devices are plugged /
// unplugged. Uses `usbmux` under the hood. The dependency is loaded lazily
// so the orchestrator still boots on hosts without libimobiledevice.

import { EventEmitter } from 'events';
import { createLogger } from '@xenon/core';

const log = createLogger('IosTracker');

export interface IosTrackerEvents {
  attached: (device: { udid: string; serialNumber?: string; properties?: any }) => void;
  detached: (device: { udid: string; serialNumber?: string }) => void;
}

export class IosTracker extends EventEmitter {
  private listener: any = null;
  private available = false;

  start(): void {
    if (this.listener) return;
    try {
      const usbmux = require('usbmux');
      this.listener = usbmux.createListener();
      this.available = true;
      this.listener.on('attached', (dev: any) => {
        log.info(`iOS device attached: ${dev.properties?.SerialNumber ?? dev.udid}`);
        this.emit('attached', {
          udid: dev.udid ?? dev.properties?.SerialNumber,
          serialNumber: dev.properties?.SerialNumber,
          properties: dev.properties,
        });
      });
      this.listener.on('detached', (dev: any) => {
        log.info(`iOS device detached: ${dev.udid}`);
        this.emit('detached', { udid: dev.udid });
      });
    } catch (err: any) {
      log.debug(`usbmux unavailable — IosTracker disabled: ${err.message}`);
      this.available = false;
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  stop(): void {
    if (!this.listener) return;
    try {
      this.listener.end?.();
    } catch {
      /* noop */
    }
    this.listener = null;
    this.available = false;
  }
}
