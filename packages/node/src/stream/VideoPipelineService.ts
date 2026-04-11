import { spawn, ChildProcess } from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { createLogger, ProcessRegistry } from '@xenon/core';

const log = createLogger('VideoPipelineService');

export interface VideoPipelineOptions {
  sessionId: string;
  udid: string;
  resolution?: string;
  bitrate?: string;
  mjpegPort?: number;
  outputDir?: string;
}

interface VideoPipelineServiceDeps {
  processRegistry: ProcessRegistry;
  sessionAssetsPath?: string;
}

export class VideoPipelineService {
  private activeRecordings: Map<string, ChildProcess> = new Map();
  private recordingPaths: Map<string, string> = new Map();
  private readonly isMac: boolean;
  private readonly deps: VideoPipelineServiceDeps;

  constructor(deps: VideoPipelineServiceDeps) {
    this.deps = deps;
    this.isMac = os.platform() === 'darwin';
  }

  async startRecording(options: VideoPipelineOptions): Promise<void> {
    const { sessionId } = options;

    if (this.activeRecordings.has(sessionId)) {
      log.warn(`Recording already in progress for session ${sessionId}`);
      return;
    }

    const mjpegPort = options.mjpegPort;
    if (!mjpegPort) {
      log.warn(`No MJPEG port provided for session ${sessionId}. Recording requires an active stream.`);
      return;
    }

    const mjpegUrl = `http://127.0.0.1:${mjpegPort}`;
    const assetsPath = this.deps.sessionAssetsPath || os.tmpdir();
    const outputDir = options.outputDir || path.join(assetsPath, sessionId, 'video');

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
    const outputPath = path.join(outputDir, `${sessionId}.mp4`);

    log.info(`Starting HW-accelerated recording for ${sessionId} from ${mjpegUrl}`);

    await new Promise((r) => setTimeout(r, 500));

    const ffmpegArgs = this.buildFfmpegArgs(mjpegUrl, outputPath);
    const procId = `video-${sessionId}`;

    const ffmpegProc = spawn('ffmpeg', ffmpegArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    ffmpegProc.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString();
      if (msg.toLowerCase().includes('error')) {
        log.error(`FFMPEG Error [${sessionId}]: ${msg}`);
      }
    });

    ffmpegProc.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        log.warn(`FFMPEG for ${sessionId} exited with code ${code}`);
      }
      this.activeRecordings.delete(sessionId);
    });

    this.deps.processRegistry.register(procId, ffmpegProc);
    this.activeRecordings.set(sessionId, ffmpegProc);
    this.recordingPaths.set(sessionId, outputPath);
  }

  async stopRecording(sessionId: string): Promise<string | null> {
    const proc = this.activeRecordings.get(sessionId);
    const recordedPath = this.recordingPaths.get(sessionId);

    if (!proc) {
      const result = recordedPath || null;
      this.recordingPaths.delete(sessionId);
      return result;
    }

    log.info(`Stopping recording for ${sessionId}`);

    return new Promise((resolve) => {
      const forceKillTimer = setTimeout(() => {
        log.warn(`Force-killing FFMPEG for ${sessionId} after timeout`);
        proc.kill('SIGKILL');
      }, 10_000);

      proc.on('exit', () => {
        clearTimeout(forceKillTimer);
        this.activeRecordings.delete(sessionId);
        this.recordingPaths.delete(sessionId);
        resolve(recordedPath || null);
      });

      proc.kill('SIGINT');
    });
  }

  isRecording(sessionId: string): boolean {
    return this.activeRecordings.has(sessionId) || this.recordingPaths.has(sessionId);
  }

  async cleanup(): Promise<void> {
    log.info(`Cleaning up ${this.activeRecordings.size} active recordings`);
    for (const [, proc] of this.activeRecordings.entries()) {
      proc.kill('SIGINT');
    }
    this.activeRecordings.clear();
  }

  private buildFfmpegArgs(mjpegUrl: string, outputPath: string): string[] {
    const args = [
      '-y',
      '-loglevel', 'error',
      '-reconnect', '1',
      '-reconnect_at_eof', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-probesize', '32',
      '-analyzeduration', '0',
      '-f', 'mjpeg',
      '-i', mjpegUrl,
      '-pix_fmt', 'yuv420p',
    ];

    if (this.isMac) {
      args.push('-c:v', 'h264_videotoolbox');
      args.push('-realtime', '1');
      args.push('-q:v', '50');
    } else {
      args.push('-c:v', 'libx264');
      args.push('-preset', 'veryfast');
      args.push('-crf', '25');
    }

    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof');
    args.push(outputPath);

    return args;
  }
}
