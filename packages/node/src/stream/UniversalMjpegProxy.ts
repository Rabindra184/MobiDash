import http from 'http';
import { createLogger } from '@xenon/core';

const log = createLogger('MjpegProxy');

// Minimal local types to avoid express dep complications
interface ProxyRequest {
  on(event: 'close', cb: () => void): void;
}
interface ProxyResponse {
  writeHead(code: number, headers: Record<string, string>): void;
  pipe?: any;
  writableEnded: boolean;
  end(msg?: string): void;
  status?(code: number): ProxyResponse;
}

export class UniversalMjpegProxy {
  public readonly url: string;
  private activeRequests: Set<http.ClientRequest> = new Set();

  constructor(url: string) {
    this.url = url;
  }

  proxyRequest(req: ProxyRequest, res: any): void {
    const parsedUrl = new URL(this.url);

    const options: http.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname,
      method: 'GET',
      headers: {
        Accept: 'multipart/x-mixed-replace',
      },
    };

    const proxyReq = http.request(options, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 200, {
        'Content-Type': proxyRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=BoundaryString',
        'Cache-Control': 'no-cache',
        Connection: 'close',
        Pragma: 'no-cache',
      });

      proxyRes.pipe(res);

      proxyRes.on('error', () => {
        if (!res.writableEnded) res.end();
      });
    });

    this.activeRequests.add(proxyReq);

    proxyReq.on('error', (err: any) => {
      log.debug(`MJPEG proxy error: ${err.message}`);
      this.activeRequests.delete(proxyReq);
      if (!res.writableEnded) {
        if (typeof res.status === 'function') {
          res.status(502).end('Stream unavailable');
        } else {
          res.end('Stream unavailable');
        }
      }
    });

    req.on('close', () => {
      proxyReq.destroy();
      this.activeRequests.delete(proxyReq);
    });

    proxyReq.end();
  }

  stop(): void {
    for (const req of this.activeRequests) {
      try { req.destroy(); } catch { /* ignore */ }
    }
    this.activeRequests.clear();
  }
}
