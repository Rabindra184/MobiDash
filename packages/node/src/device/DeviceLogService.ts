import { spawn, ChildProcess } from 'child_process';
import { createLogger, ProcessRegistry } from '@xenon/core';

const log = createLogger('DeviceLogService');

const MAX_BUFFER_SIZE = 5_000;

interface LogEntry {
  udid:      string;
  line:      string;
  timestamp: number;
}

interface CaptureSession {
  proc: ChildProcess | null;
  logs: LogEntry[];
  lastLineHash?: string;
}

interface DeviceLogServiceDeps {
  processRegistry: ProcessRegistry;
}

export class DeviceLogService {
  private activeCaptures: Map<string, CaptureSession> = new Map();
  private readonly deps: DeviceLogServiceDeps;

  constructor(deps: DeviceLogServiceDeps) {
    this.deps = deps;
  }

  startCapture(udid: string, platform: 'android' | 'ios'): void {
    if (this.activeCaptures.has(udid)) {
      log.warn(`Log capture already active for device ${udid}`);
      return;
    }

    const session: CaptureSession = { proc: null, logs: [] };
    this.activeCaptures.set(udid, session);

    try {
      const { command, args } = this.buildCaptureCommand(udid, platform);
      const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const procId = `log-${udid}`;
      this.deps.processRegistry.register(procId, proc);
      session.proc = proc;

      let lineBuf = '';
      proc.stdout?.on('data', (data: Buffer) => {
        lineBuf += data.toString();
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length > 0) {
            this.bufferLine(udid, trimmed);
          }
        }
      });

      proc.on('exit', (code) => {
        if (code !== 0 && code !== null) {
          log.warn(`Log capture for ${udid} exited with code ${code}`);
        }
        this.activeCaptures.delete(udid);
      });

      log.info(`Log capture started for ${udid} (${platform})`);
    } catch (err: any) {
      log.error(`Failed to start log capture for ${udid}: ${err.message}`);
      this.activeCaptures.delete(udid);
    }
  }

  stopCapture(udid: string): void {
    const session = this.activeCaptures.get(udid);
    if (!session) return;
    session.proc?.kill('SIGTERM');
    this.activeCaptures.delete(udid);
    log.info(`Log capture stopped for ${udid}`);
  }

  stopAll(): void {
    for (const udid of Array.from(this.activeCaptures.keys())) {
      this.stopCapture(udid);
    }
  }

  flush(): LogEntry[] {
    const all: LogEntry[] = [];
    for (const session of this.activeCaptures.values()) {
      all.push(...session.logs);
      session.logs = [];
    }
    return all;
  }

  activeCaptureCount(): number {
    return this.activeCaptures.size;
  }

  private bufferLine(udid: string, line: string): void {
    const session = this.activeCaptures.get(udid);
    if (!session) return;

    const lineHash = line;
    if (session.lastLineHash === lineHash) return;
    session.lastLineHash = lineHash;

    if (session.logs.length >= MAX_BUFFER_SIZE) {
      session.logs.shift();
    }

    session.logs.push({ udid, line, timestamp: Date.now() });
  }

  private buildCaptureCommand(udid: string, platform: 'android' | 'ios'): { command: string; args: string[] } {
    if (platform === 'android') {
      return {
        command: 'adb',
        args: ['-s', udid, 'logcat', '-v', 'threadtime', '*:I'],
      };
    }
    const isRealDevice = udid.length >= 36 && udid.includes('-');
    if (isRealDevice) {
      return {
        command: 'ios',
        args: ['syslog', '--udid', udid],
      };
    }
    return {
      command: 'xcrun',
      args: ['simctl', 'spawn', udid, 'log', 'stream', '--level', 'info'],
    };
  }
}
