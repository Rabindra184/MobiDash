import { spawn } from 'child_process';
import { createLogger, ProcessRegistry } from '@xenon/core';
import { metrics } from '@opentelemetry/api';

const log = createLogger('StreamManager');

const meter = metrics.getMeter('xenon-node');
const ffmpegActiveGauge = meter.createObservableGauge('ffmpeg.active_processes', {
  description: 'Number of concurrent FFmpeg recording processes',
});
let callbackRegistered = false;

interface StreamManagerOptions {
  processRegistry: ProcessRegistry;
  maxConcurrent: number;
}

interface StreamSession {
  procId: string;
  udid: string;
}

export class StreamManager {
  private readonly active: Map<string, StreamSession> = new Map();

  constructor(private readonly opts: StreamManagerOptions) {
    if (!callbackRegistered) {
      callbackRegistered = true;
      ffmpegActiveGauge.addCallback((result) => {
        result.observe(this.active.size);
      });
    }
  }

  async start(sessionId: string, udid: string, platform: 'android' | 'ios'): Promise<void> {
    if (this.active.size >= this.opts.maxConcurrent) {
      throw new Error(`StreamManager at max concurrent streams (${this.opts.maxConcurrent})`);
    }

    const procId = `stream-${sessionId}`;

    const args =
      platform === 'android'
        ? [
            '-y',
            '-f',
            'android_camera',
            '-i',
            udid,
            '-vcodec',
            'libx264',
            '-f',
            'mp4',
            `/tmp/xenon-${sessionId}.mp4`,
          ]
        : [
            '-y',
            '-f',
            'avfoundation',
            '-i',
            udid,
            '-vcodec',
            'libx264',
            '-f',
            'mp4',
            `/tmp/xenon-${sessionId}.mp4`,
          ];

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.opts.processRegistry.register(procId, proc);
    this.active.set(sessionId, { procId, udid });

    proc.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        log.warn(`FFmpeg exited with code ${code} for session ${sessionId}`);
      }
      this.active.delete(sessionId);
    });

    log.info(`Stream started for session ${sessionId} (device: ${udid})`);
  }

  stop(sessionId: string): void {
    const session = this.active.get(sessionId);
    if (!session) return;
    this.opts.processRegistry.kill(session.procId);
    this.active.delete(sessionId);
    log.info(`Stream stopped for session ${sessionId}`);
  }

  stopAll(): void {
    for (const sessionId of this.active.keys()) {
      this.stop(sessionId);
    }
  }

  activeCount(): number {
    return this.active.size;
  }
}
