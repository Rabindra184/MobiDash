import http from 'http';
import type { AddressInfo } from 'net';
import { run } from '../../src/index';

export interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: any;
  raw: Buffer;
}

type Answer = { status?: number; body?: unknown; headers?: Record<string, string>; text?: string };
type Handler = (req: Seen) => Answer | Promise<Answer>;

/** A small HTTP server that records what it was asked and answers from a table of handlers. */
export class FakeServer {
  readonly seen: Seen[] = [];
  private readonly handlers = new Map<string, Handler>();
  private server!: http.Server;
  url = '';

  on(method: string, path: string, handler: Handler | Answer): this {
    this.handlers.set(`${method} ${path}`, typeof handler === 'function' ? handler : () => handler);
    return this;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const url = new URL(req.url ?? '/', 'http://x');
        const raw = Buffer.concat(chunks);
        let body: any = null;
        try {
          body = raw.length ? JSON.parse(raw.toString('utf8')) : null;
        } catch {
          body = null;
        }
        const seen: Seen = {
          method: req.method ?? 'GET',
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body,
          raw,
        };
        this.seen.push(seen);
        const handler = this.handlers.get(`${seen.method} ${seen.path}`);
        const answer = handler ? await handler(seen) : { status: 404, body: { error: 'no route' } };
        const payload =
          answer.text ?? (answer.body === undefined ? '' : JSON.stringify(answer.body));
        res.writeHead(answer.status ?? 200, {
          'Content-Type':
            answer.text === undefined ? 'application/json' : 'application/octet-stream',
          ...answer.headers,
        });
        res.end(payload);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  calls(method: string, path: string): Seen[] {
    return this.seen.filter((s) => s.method === method && s.path === path);
  }
}

export const KEY = 'xk_test_0123456789abcdefSECRET';

export interface Result {
  code: number;
  out: string;
  err: string;
}

/** Runs the CLI in-process against `hub`, with a clock that sleeping moves forward. */
export async function xenon(
  hub: string | null,
  argv: string[],
  env: Record<string, string | undefined> = {},
  /** `stopAfterSleeps`: abort the run's signal (as SIGINT or SIGTERM) after that many sleeps. */
  opts: { stopAfterSleeps?: number; stopWith?: 'SIGINT' | 'SIGTERM' } = {},
): Promise<Result> {
  let out = '';
  let err = '';
  let clock = 1_000_000;
  let sleeps = 0;
  const stop = new AbortController();
  const code = await run(argv, {
    env: { ...(hub && { XENON_HUB_URL: hub }), XENON_API_KEY: KEY, ...env },
    io: { out: (t) => (out += t), err: (t) => (err += t) },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (opts.stopAfterSleeps !== undefined && ++sleeps >= opts.stopAfterSleeps) {
        stop.abort(opts.stopWith ?? 'SIGINT');
      }
    },
    signal: stop.signal,
  });
  return { code, out, err };
}
