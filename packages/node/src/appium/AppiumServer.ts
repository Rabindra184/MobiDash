import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { createLogger } from '@xenon/core';
import type { ProcessRegistry } from '@xenon/core';

const log = createLogger('AppiumServer');

export interface AppiumServerOptions {
  port: number;
  basePath?: string; // default '/'
  host?: string; // default '0.0.0.0'
  readyTimeoutMs?: number; // default 30_000
  processRegistry: ProcessRegistry;
  binaryPath?: string; // override for tests
  extraArgs?: string[];
}

export class AppiumServer {
  private proc: ReturnType<typeof spawn> | null = null;
  private readonly opts: Required<Omit<AppiumServerOptions, 'binaryPath' | 'extraArgs'>> & {
    binaryPath?: string;
    extraArgs: string[];
  };
  private registryId: string | null = null;

  constructor(opts: AppiumServerOptions) {
    this.opts = {
      port: opts.port,
      basePath: opts.basePath ?? '/',
      host: opts.host ?? '0.0.0.0',
      readyTimeoutMs: opts.readyTimeoutMs ?? 30_000,
      processRegistry: opts.processRegistry,
      binaryPath: opts.binaryPath,
      extraArgs: opts.extraArgs ?? [],
    };
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error('AppiumServer already started');

    const script = this.opts.binaryPath ?? this.resolveScript();
    const args = [
      script,
      '--port',
      String(this.opts.port),
      '--address',
      this.opts.host,
      '--base-path',
      this.opts.basePath,
      ...this.opts.extraArgs,
    ];

    log.info(`Spawning Appium: ${process.execPath} ${args.join(' ')}`);
    this.proc = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    this.registryId = `appium-${this.opts.port}`;
    this.opts.processRegistry.register(this.registryId, this.proc);

    this.proc.stdout?.on('data', (d: Buffer) => log.debug(`[appium] ${d.toString().trim()}`));
    this.proc.stderr?.on('data', (d: Buffer) => log.info(`[appium:err] ${d.toString().trim()}`));
    this.proc.on('exit', (code, signal) => {
      log.warn(`Appium exited (code=${code}, signal=${signal})`);
      this.proc = null;
      this.registryId = null;
    });

    try {
      await this.waitReady();
    } catch (err) {
      await this.stop();
      throw err;
    }
    log.info(`Appium ready at http://${this.opts.host}:${this.opts.port}${this.opts.basePath}`);
  }

  async stop(): Promise<void> {
    if (!this.proc && !this.registryId) return;
    log.info('Stopping Appium server');
    if (this.registryId) {
      this.opts.processRegistry.kill(this.registryId);
      this.registryId = null;
    } else if (this.proc) {
      this.proc.kill('SIGTERM');
    }
    this.proc = null;
  }

  isRunning(): boolean {
    return this.proc !== null;
  }

  statusUrl(): string {
    const base = this.opts.basePath.endsWith('/')
      ? this.opts.basePath.slice(0, -1)
      : this.opts.basePath;
    return `http://${this.opts.host === '0.0.0.0' ? 'localhost' : this.opts.host}:${this.opts.port}${base}/status`;
  }

  private resolveScript(): string {
    // Locate appium's JS entry script. We always invoke it via `process.execPath`
    // (the current Node) so no execute bit / shell shim is required.
    const pkgJsonPath = require.resolve('appium/package.json');
    const pkgDir = path.dirname(pkgJsonPath);
    // Prefer the bin entry declared in package.json; fall back to index.js.
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      bin?: Record<string, string> | string;
    };
    const relBin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.appium ?? 'index.js');
    return path.join(pkgDir, relBin);
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + this.opts.readyTimeoutMs;
    const url = this.statusUrl();
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url);
        if (res.ok) return;
      } catch {
        // not ready yet
      }
      if (!this.proc) throw new Error('Appium process exited before becoming ready');
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(
      `Appium did not become ready within ${this.opts.readyTimeoutMs}ms (url: ${url})`,
    );
  }
}
