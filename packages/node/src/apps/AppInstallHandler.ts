import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '@xenon/core';
import type { InstallAppPayload, InstallResultPayload } from '@xenon/core';
import type { DeviceResolver } from '../control/DeviceResolver';

const log = createLogger('AppInstallHandler');

export interface HttpDownloader {
  download(url: string, dest: string): Promise<void>;
}

export interface AppInstallHandlerDeps {
  resolver: DeviceResolver;
  downloader?: HttpDownloader;
  tmpDir?: string;
}

export class AppInstallHandler {
  private readonly resolver: DeviceResolver;
  private readonly downloader: HttpDownloader;
  private readonly tmpDir: string;

  constructor(deps: AppInstallHandlerDeps) {
    this.resolver = deps.resolver;
    this.downloader = deps.downloader ?? defaultDownloader();
    this.tmpDir = deps.tmpDir ?? path.join(os.tmpdir(), 'xenon-installs');
    if (!fs.existsSync(this.tmpDir)) fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  async handle(payload: InstallAppPayload): Promise<InstallResultPayload> {
    const { installId, udid, appSource, platform } = payload;
    let localPath = appSource;
    let downloaded = false;

    try {
      const resolved = await this.resolver.resolve(udid);
      if (!resolved) throw new Error(`Device ${udid} not found on this Node`);
      const { manager } = resolved;
      if (!manager?.installApp) throw new Error(`No installApp for platform ${platform}`);

      if (/^https?:\/\//i.test(appSource)) {
        const ext = platform === 'ios' ? '.ipa' : '.apk';
        localPath = path.join(this.tmpDir, `${installId}${ext}`);
        log.info(`Downloading ${appSource} → ${localPath}`);
        await this.downloader.download(appSource, localPath);
        downloaded = true;
      }

      if (!fs.existsSync(localPath)) {
        throw new Error(`App file not found: ${localPath}`);
      }

      await manager.installApp(udid, localPath);
      log.info(`Install ${installId} succeeded on ${udid}`);
      return { installId, udid, success: true };
    } catch (err: any) {
      log.error(`Install ${installId} failed on ${udid}: ${err.message}`);
      return { installId, udid, success: false, message: err.message };
    } finally {
      if (downloaded) {
        await fs.promises.unlink(localPath).catch(() => {});
      }
    }
  }
}

function defaultDownloader(): HttpDownloader {
  return {
    async download(url: string, dest: string): Promise<void> {
      const axios = (await import('axios')).default;
      const response = await axios.get(url, { responseType: 'stream' });
      await new Promise<void>((resolve, reject) => {
        const stream = fs.createWriteStream(dest);
        response.data.pipe(stream);
        stream.on('finish', () => resolve());
        stream.on('error', reject);
        response.data.on('error', reject);
      });
    },
  };
}
