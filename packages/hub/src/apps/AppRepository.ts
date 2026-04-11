import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import { createLogger } from '@xenon/core';

const log = createLogger('AppRepository');

export interface AppRecord {
  id: string;
  name: string;
  filename: string;
  filepath: string;
  mimetype: string;
  size: number;
  packageName?: string | null;
  version?: string | null;
  platform?: string | null;
  md5?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadedFile {
  name: string;
  data: Buffer;
  mimetype: string;
  size: number;
}

export interface FsAdapter {
  ensureDir(dir: string): Promise<void>;
  writeFile(filepath: string, data: Buffer): Promise<void>;
  exists(filepath: string): Promise<boolean>;
  remove(filepath: string): Promise<void>;
}

/**
 * Default filesystem adapter using Node built-ins (fs/promises + fs.existsSync).
 */
const defaultFs: FsAdapter = {
  async ensureDir(dir: string) {
    await fsp.mkdir(dir, { recursive: true });
  },
  async writeFile(filepath: string, data: Buffer) {
    await fsp.writeFile(filepath, data);
  },
  async exists(filepath: string) {
    return fs.existsSync(filepath);
  },
  async remove(filepath: string) {
    await fsp.unlink(filepath).catch(() => {});
  },
};

export class AppRepository {
  constructor(
    private prisma: any,
    private appsPath: string,
    private fsAdapter: FsAdapter = defaultFs,
  ) {
    // Fire-and-forget directory ensure; non-critical for test flows that stub fsAdapter.
    this.ensureDir().catch((err) => log.error(`ensureDir failed: ${err.message}`));
  }

  private async ensureDir(): Promise<void> {
    try {
      await this.fsAdapter.ensureDir(this.appsPath);
    } catch (err: any) {
      log.error(`Failed to create apps directory at ${this.appsPath}: ${err.message}`);
    }
  }

  async listApps(): Promise<AppRecord[]> {
    return this.prisma.app.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async getAppById(id: string): Promise<AppRecord | null> {
    return this.prisma.app.findUnique({ where: { id } });
  }

  async uploadApp(file: UploadedFile): Promise<AppRecord> {
    if (!file || !file.data) {
      throw new Error('No file data provided');
    }

    await this.ensureDir();

    const md5 = crypto.createHash('md5').update(file.data).digest('hex');
    const existing = await this.prisma.app.findUnique({ where: { md5 } });
    if (existing) {
      log.info(`App with MD5 ${md5} already exists (id: ${existing.id}). Returning existing.`);
      return existing;
    }

    const id = crypto.randomUUID();
    const extension = path.extname(file.name).toLowerCase();
    const filepath = path.join(this.appsPath, `${id}${extension}`);

    await this.fsAdapter.writeFile(filepath, file.data);

    const platform = this.detectPlatform(file.name);

    return this.prisma.app.create({
      data: {
        id,
        name: file.name,
        filename: file.name,
        filepath,
        mimetype: file.mimetype,
        size: file.size,
        platform,
        md5,
      },
    });
  }

  async deleteApp(id: string): Promise<void> {
    const app = await this.getAppById(id);
    if (!app) return;

    if (await this.fsAdapter.exists(app.filepath)) {
      await this.fsAdapter.remove(app.filepath);
    }
    await this.prisma.app.delete({ where: { id } });
  }

  detectPlatform(filename: string): string | null {
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.apk') return 'android';
    if (ext === '.ipa') return 'ios';
    return null;
  }
}
