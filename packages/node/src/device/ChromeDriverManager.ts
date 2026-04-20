// Ported from xenon/src/device-managers/ChromeDriverManager.ts — no TypeDI.
//
// Thin wrapper around `appium-chromedriver`'s ChromedriverStorageClient. Used
// to sync the correct ChromeDriver binary for the Chromium browser version
// on a target device. The ChromeDriver dependency is loaded lazily because
// many hosts have no Chromium install (iOS-only farms, Linux headless).

import { createLogger } from '@xenon/core';

const log = createLogger('ChromeDriverManager');

export interface ChromeDriverSyncOptions {
  /** Browser version string (e.g. "126.0.6478.62") present on the device. */
  version: string;
}

export class ChromeDriverManager {
  private client: any;
  private osInfo: any;
  private mapping: any;
  private tempDirectory: string;

  private constructor(client: any, osInfo: any, mapping: any, tempDirectory: string) {
    this.client = client;
    this.osInfo = osInfo;
    this.mapping = mapping;
    this.tempDirectory = tempDirectory;
  }

  /**
   * Lazily loads `appium-chromedriver`. Returns `null` if the dependency
   * isn't installed (so the orchestrator still boots on hosts without
   * Chromium tooling).
   */
  static async create(): Promise<ChromeDriverManager | null> {
    try {
      const cdUtils = require('appium-chromedriver');
      const { ChromedriverStorageClient, getChromedriverBinaryPath, getModuleRoot, getOsInfo } =
        cdUtils;
      if (!ChromedriverStorageClient) throw new Error('ChromedriverStorageClient export missing');

      const tmpRoot = typeof getModuleRoot === 'function' ? getModuleRoot() : process.cwd();
      const osInfo = typeof getOsInfo === 'function' ? await getOsInfo() : {};
      const dir =
        typeof getChromedriverBinaryPath === 'function'
          ? await getChromedriverBinaryPath(tmpRoot)
          : tmpRoot;
      const client = new ChromedriverStorageClient({ chromedriverDir: dir });
      const mapping =
        typeof client.retrieveMapping === 'function' ? await client.retrieveMapping(true) : {};
      return new ChromeDriverManager(client, osInfo, mapping, tmpRoot);
    } catch (err: any) {
      log.debug(`appium-chromedriver unavailable: ${err.message}`);
      return null;
    }
  }

  /**
   * Sync the ChromeDriver binary for the target browser version. No-op if
   * `appium-chromedriver` isn't installed.
   */
  async downloadChromeDriver(opts: ChromeDriverSyncOptions): Promise<any> {
    if (!this.client?.syncDrivers) return null;
    try {
      return await this.client.syncDrivers({
        osInfo: this.osInfo,
        minBrowserVersion: [opts.version],
      });
    } catch (err: any) {
      log.warn(`ChromeDriver sync failed for ${opts.version}: ${err.message}`);
      return null;
    }
  }

  getMapping(): any {
    return this.mapping;
  }
}
