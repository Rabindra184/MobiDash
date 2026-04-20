// Ported from xenon/src/profiling/AndroidAppProfiler.ts — dependency-free
// variant using child_process.spawn (no teen_process / bluebird).
//
// Samples CPU% and memory per-process for a target app package by tailing
// `adb shell top -o %CPU,RSS,ARGS`. Emits 'output' events per parsed row
// and retains them in an in-memory log that `getLogs()` drains.

import { spawn, ChildProcess, execFile } from 'child_process';
import { EventEmitter } from 'events';
import { promisify } from 'util';
import { createLogger } from '@xenon/core';

const execFilePromise = promisify(execFile);
const log = createLogger('AndroidAppProfiler');

export interface ProfilingData {
  timestamp: string;
  cpu: string;
  memory: string;
  total_cpu_used: number;
  total_memory_used: number;
  raw_cpu_log: string;
  raw_memory_log: string;
}

export interface DeviceInfo {
  total_cpu: number;
  total_memory: number | string;
  api_level: number;
}

export interface AndroidAppProfilerOptions {
  udid: string;
  appPackage: string;
  adbPath?: string;
}

export class AndroidAppProfiler extends EventEmitter {
  private readonly udid: string;
  private readonly appPackage: string;
  private readonly adbPath: string;
  private proc: ChildProcess | null = null;
  private logs: ProfilingData[] = [];
  private deviceInfo?: DeviceInfo;

  constructor(opts: AndroidAppProfilerOptions) {
    super();
    this.udid = opts.udid;
    this.appPackage = opts.appPackage;
    this.adbPath = opts.adbPath ?? 'adb';
  }

  async startCapture(): Promise<void> {
    if (this.proc) {
      log.warn(`Profiler already running for ${this.udid}`);
      return;
    }
    this.deviceInfo = await this.getDeviceInfo();

    const args = ['-s', this.udid, 'shell', 'top', '-o', '%CPU,RSS,ARGS', '-s', '1', '-d', '2'];
    // `-m N` caps process count; only valid on API 28+.
    if (this.deviceInfo.api_level >= 28) args.push('-m', '20');

    const proc = spawn(this.adbPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;

    let buffered = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? '';
      if (lines.length > 3 && lines[3]) this.handleFrame(lines);
    });
    proc.stderr?.on('data', () => {
      /* swallow adb noise */
    });
    proc.on('exit', () => {
      this.proc = null;
    });
    proc.on('error', (err) => {
      log.warn(`adb top spawn failed for ${this.udid}: ${err.message}`);
      this.proc = null;
    });

    // Give the process a moment to produce first frame before returning.
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
  }

  private handleFrame(lines: string[]): void {
    const sys = {
      total_cpu_used: this.getSystemCpuUsage(lines[3]),
      total_memory_used: this.getSystemMemoryUsage(lines[1]),
      raw_cpu_log: lines[3],
      raw_memory_log: lines[1],
    };
    if (sys.total_cpu_used === 0 && sys.total_memory_used === 0) return;

    for (const rawLine of lines.slice(4)) {
      const line = rawLine.replace(/\r/g, '').trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 3) continue;
      const [cpu, memory, pkg] = parts;
      if (!cpu || cpu === '0' || cpu === '%CPU' || isNaN(parseFloat(cpu))) continue;

      if (pkg === this.appPackage) {
        const entry: ProfilingData = {
          timestamp: new Date().toISOString(),
          cpu,
          memory,
          ...sys,
        };
        this.logs.push(entry);
        this.emit('output', entry);
      }
    }
  }

  async stopCapture(): Promise<void> {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    try {
      proc.removeAllListeners('exit');
      proc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        proc.on('exit', finish);
        setTimeout(() => {
          if (!proc.killed) proc.kill('SIGKILL');
          finish();
        }, 2000);
      });
    } catch (err: any) {
      log.debug(`stopCapture swallow: ${err?.message ?? err}`);
    }
  }

  getLogs(): ProfilingData[] {
    // Dedupe by timestamp — very tight sampling can produce same timestamp.
    const seen = new Set<string>();
    return this.logs.filter((e) => {
      if (seen.has(e.timestamp)) return false;
      seen.add(e.timestamp);
      return true;
    });
  }

  clearLogs(): void {
    this.logs = [];
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    return {
      total_cpu: await this.getTotalCpus(),
      total_memory: await this.getTotalMemory(),
      api_level: await this.getAndroidApiLevel(),
    };
  }

  private async adbStdout(args: string[]): Promise<string> {
    const { stdout } = await execFilePromise(this.adbPath, args, { maxBuffer: 2 * 1024 * 1024 });
    return stdout;
  }

  private async getAndroidApiLevel(): Promise<number> {
    if (this.deviceInfo?.api_level) return this.deviceInfo.api_level;
    try {
      const out = await this.adbStdout([
        '-s',
        this.udid,
        'shell',
        'getprop',
        'ro.build.version.sdk',
      ]);
      return Number(out.trim()) || 0;
    } catch {
      return 0;
    }
  }

  private async getTotalCpus(): Promise<number> {
    try {
      const out = await this.adbStdout(['-s', this.udid, 'shell', 'cat', '/proc/cpuinfo']);
      return (out.match(/processor/g) ?? []).length;
    } catch {
      return 0;
    }
  }

  private async getTotalMemory(): Promise<number | string> {
    try {
      const out = await this.adbStdout(['-s', this.udid, 'shell', 'cat', '/proc/meminfo']);
      const match = out.match(/MemTotal:.*[0-9]/g);
      return match && match.length ? match[0].replace(/[^0-9]/g, '') : 0;
    } catch {
      return 0;
    }
  }

  private getSystemCpuUsage(logLine: string): number {
    if (!logLine) return 0;
    const cpuMatch = logLine.match(/([0-9]+)%cpu/);
    const cpuTotal = cpuMatch ? Number(cpuMatch[1]) : 0;
    let used = 0;
    for (const type of ['user', 'nice', 'sys', 'iow', 'irq', 'sirq', 'host']) {
      const m = logLine.match(new RegExp(`([0-9]+)%${type}`));
      used += m ? Number(m[1]) : 0;
    }
    return used > cpuTotal ? cpuTotal : used;
  }

  private getSystemMemoryUsage(logLine: string): number {
    if (!logLine) return 0;
    const kMatch = logLine.match(/([0-9]+)k used/i);
    if (kMatch) return Number(kMatch[1]);
    const gMatch = logLine.match(/(([1-9]\d*)(\.\d+)?)G used/i);
    return gMatch ? Math.ceil(parseFloat(gMatch[1]) * 1024 * 1024) : 0;
  }
}
