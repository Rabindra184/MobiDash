import { spawn, ChildProcess } from 'child_process';
import http from 'http';
import net from 'net';
import { createLogger } from '@xenon/core';
import { IDeviceStore } from '../control/DeviceResolver';

const log = createLogger('AndroidStream');

// Local helper (getFreePort not exported from @xenon/core)
async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

// ffmpeg-installer may not be present in node's node_modules — degrade gracefully.
let FFMPEG_PATH: string = 'ffmpeg';
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const installer = require('@ffmpeg-installer/ffmpeg');
  if (installer && installer.path) {
    FFMPEG_PATH = installer.path;
  }
} catch {
  // fall back to PATH-resolved ffmpeg
}

export interface AndroidStreamSession {
  udid: string;
  mjpegPort: number;
  server: http.Server | { close: (cb?: () => void) => void } | null;
  captureProc?: ChildProcess | null;
  ffmpegProc?: ChildProcess | null;
  status: 'starting' | 'running' | 'stopping' | 'error';
  lastViewerAt: number;
  viewerCount: number;
  clients?: Set<http.ServerResponse>;
  latestFrame?: Buffer | null;
}

export interface AndroidStreamOptions {
  enableWatchdog?: boolean;
  idleTimeoutMs?: number;
  frameIntervalMs?: number;
}

export interface StartStreamResult {
  mjpegPort: number;
}

export class AndroidStreamService {
  private sessions: Map<string, AndroidStreamSession> = new Map();
  private startPromises: Map<string, Promise<StartStreamResult>> = new Map();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private readonly options: Required<AndroidStreamOptions>;

  constructor(
    private deviceStore: IDeviceStore,
    options: AndroidStreamOptions = {},
  ) {
    this.options = {
      enableWatchdog: options.enableWatchdog ?? true,
      idleTimeoutMs: options.idleTimeoutMs ?? 5 * 60_000,
      frameIntervalMs: options.frameIntervalMs ?? 100,
    };

    if (this.options.enableWatchdog) {
      this.startWatchdog();
    }
  }

  getStreamStatus(udid: string): AndroidStreamSession | undefined {
    return this.sessions.get(udid);
  }

  updateViewerCount(udid: string, delta: number): void {
    const session = this.sessions.get(udid);
    if (!session) return;
    session.viewerCount = Math.max(0, session.viewerCount + delta);
    session.lastViewerAt = Date.now();
  }

  async startStream(udid: string): Promise<StartStreamResult> {
    // Idempotency: in-flight start
    const inflight = this.startPromises.get(udid);
    if (inflight) {
      return inflight;
    }

    // Already running
    const existing = this.sessions.get(udid);
    if (existing && existing.status === 'running') {
      return { mjpegPort: existing.mjpegPort };
    }

    const startPromise = (async (): Promise<StartStreamResult> => {
      const device = await this.deviceStore.findDevice({ udid });
      if (!device) {
        throw new Error(`Device ${udid} not found`);
      }
      if (device.platform !== 'android') {
        throw new Error(`AndroidStreamService cannot stream ${device.platform} device ${udid}`);
      }

      const mjpegPort = await getFreePort();
      log.info(`Starting Android stream for ${udid} on port ${mjpegPort}`);

      const clients = new Set<http.ServerResponse>();
      const session: AndroidStreamSession = {
        udid,
        mjpegPort,
        server: null,
        captureProc: null,
        ffmpegProc: null,
        status: 'starting',
        lastViewerAt: Date.now(),
        viewerCount: 0,
        clients,
        latestFrame: null,
      };
      this.sessions.set(udid, session);

      const boundary = 'xenonboundary';
      const server = http.createServer((req, res) => {
        res.writeHead(200, {
          'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
          'Cache-Control': 'no-cache',
          Connection: 'close',
          Pragma: 'no-cache',
        });
        clients.add(res);
        this.updateViewerCount(udid, 1);

        if (session.latestFrame) {
          this.writeFrame(res, session.latestFrame, boundary);
        }

        const cleanupClient = () => {
          if (clients.delete(res)) {
            this.updateViewerCount(udid, -1);
          }
        };
        req.on('close', cleanupClient);
        res.on('close', cleanupClient);
        res.on('error', cleanupClient);
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(mjpegPort, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });

      session.server = server;

      // Start ADB screencap -> ffmpeg JPEG loop
      this.startCaptureLoop(session).catch((err) => {
        log.error(`Capture loop error for ${udid}: ${err?.message || err}`);
        session.status = 'error';
      });

      session.status = 'running';
      try {
        await this.deviceStore.updateDevice(udid, device.host, { mjpegServerPort: mjpegPort });
      } catch (err: any) {
        log.warn(`Failed to persist mjpegServerPort for ${udid}: ${err?.message || err}`);
      }

      return { mjpegPort };
    })();

    this.startPromises.set(udid, startPromise);
    try {
      return await startPromise;
    } finally {
      this.startPromises.delete(udid);
    }
  }

  private async startCaptureLoop(session: AndroidStreamSession): Promise<void> {
    const { udid } = session;
    // Pipe: adb exec-out screencap (raw) -> ffmpeg (rawvideo rgba) -> mjpeg frames on stdout
    // We continuously loop captures using a shell loop via adb exec-out.
    const adbArgs = ['-s', udid, 'exec-out', 'screencap'];
    const captureProc = spawn('adb', adbArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    session.captureProc = captureProc;

    captureProc.on('error', (err) => {
      log.error(`adb screencap spawn error for ${udid}: ${err.message}`);
      session.status = 'error';
    });

    // First run produces a single raw frame; we restart it in a loop via captureLoop()
    // Simple approach: parse raw header + RGBA pixels -> convert to JPEG via ffmpeg -> broadcast.
    const chunks: Buffer[] = [];
    captureProc.stdout?.on('data', (d: Buffer) => {
      chunks.push(d);
    });

    captureProc.on('exit', async () => {
      try {
        const raw = Buffer.concat(chunks);
        if (raw.length >= 16) {
          const jpeg = await this.convertRawToJpeg(raw).catch(() => null);
          if (jpeg) {
            session.latestFrame = jpeg;
            this.broadcastFrame(session, jpeg);
          }
        }
      } catch (err: any) {
        log.debug(`convertRawToJpeg failed for ${udid}: ${err?.message || err}`);
      }

      // Continue the loop unless stopping
      if (session.status === 'running') {
        setTimeout(() => {
          if (session.status === 'running') {
            this.startCaptureLoop(session).catch((e) =>
              log.debug(`restart capture loop: ${e?.message || e}`),
            );
          }
        }, this.options.frameIntervalMs);
      }
    });
  }

  private broadcastFrame(session: AndroidStreamSession, jpeg: Buffer): void {
    const boundary = 'xenonboundary';
    for (const res of session.clients || []) {
      try {
        this.writeFrame(res, jpeg, boundary);
      } catch {
        // ignore client write errors; cleanup happens on 'close'
      }
    }
  }

  private writeFrame(res: http.ServerResponse, jpeg: Buffer, boundary: string): void {
    res.write(
      `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
    );
    res.write(jpeg);
    res.write('\r\n');
  }

  private async convertRawToJpeg(raw: Buffer): Promise<Buffer> {
    // Android screencap raw format (API 28+): 16-byte header
    //   int32 width, int32 height, int32 format, int32 colorspace (optional)
    // Pixel data follows as RGBA8888 (4 bytes per pixel).
    if (raw.length < 16) {
      throw new Error('raw buffer too small');
    }
    const width = raw.readInt32LE(0);
    const height = raw.readInt32LE(4);
    // header size is 12 on older devices, 16 on newer — heuristic:
    const expected12 = 12 + width * height * 4;
    const expected16 = 16 + width * height * 4;
    let pixels: Buffer;
    if (raw.length >= expected16) {
      pixels = raw.subarray(16, expected16);
    } else if (raw.length >= expected12) {
      pixels = raw.subarray(12, expected12);
    } else {
      throw new Error(`raw buffer length ${raw.length} does not match ${width}x${height}`);
    }

    return new Promise<Buffer>((resolve, reject) => {
      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgba',
        '-s', `${width}x${height}`,
        '-i', 'pipe:0',
        '-f', 'mjpeg',
        '-q:v', '5',
        'pipe:1',
      ];
      const ff = spawn(FFMPEG_PATH, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      ff.stdout.on('data', (d: Buffer) => outChunks.push(d));
      ff.stderr.on('data', (d: Buffer) => errChunks.push(d));
      ff.on('error', reject);
      ff.on('exit', (code) => {
        if (code === 0) {
          resolve(Buffer.concat(outChunks));
        } else {
          reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(errChunks).toString()}`));
        }
      });
      ff.stdin.end(pixels);
    });
  }

  async stopStream(udid: string): Promise<void> {
    const session = this.sessions.get(udid);
    if (!session) {
      return;
    }
    session.status = 'stopping';
    log.info(`Stopping Android stream for ${udid}`);

    try {
      session.captureProc?.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      session.ffmpegProc?.kill('SIGKILL');
    } catch {
      /* ignore */
    }

    if (session.clients) {
      for (const c of session.clients) {
        try {
          c.end();
        } catch {
          /* ignore */
        }
      }
      session.clients.clear();
    }

    if (session.server) {
      try {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          try {
            (session.server as any).close(done);
          } catch {
            done();
            return;
          }
          // Safety: some mocks/stubs won't invoke the callback.
          setTimeout(done, 0);
        });
      } catch {
        /* ignore */
      }
    }

    this.sessions.delete(udid);
  }

  async cleanup(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    const udids = Array.from(this.sessions.keys());
    for (const udid of udids) {
      await this.stopStream(udid);
    }
  }

  private startWatchdog(): void {
    this.watchdogTimer = setInterval(() => {
      const now = Date.now();
      for (const [udid, session] of this.sessions.entries()) {
        if (
          session.viewerCount === 0 &&
          now - session.lastViewerAt > this.options.idleTimeoutMs
        ) {
          log.info(`Watchdog: stopping idle stream ${udid}`);
          this.stopStream(udid).catch((err) =>
            log.warn(`Watchdog stopStream failed for ${udid}: ${err?.message || err}`),
          );
        }
      }
    }, 30_000);
    this.watchdogTimer.unref?.();
  }
}
