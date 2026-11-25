/**
 * The tester's end of a Xenon private-network tunnel (docs/adr/0025-private-network-tunnels.md).
 *
 * It holds one WebSocket to the Hub, opened outbound with the tester's API key. The Hub relays
 * each connection a session's phone makes as a stream; this client dials the stream's target
 * itself, from the tester's network, and **only** when the target is on its own allowlist. The
 * Hub checks its stored list too, but this list is the authority: a tester's machine never dials
 * what its owner did not name.
 */
import net from 'net';
import { WebSocket } from 'ws';

export const FRAME_OPEN = 1;
export const FRAME_OPENED = 2;
export const FRAME_DATA = 3;
export const FRAME_ACK = 4;
export const FRAME_CLOSE = 5;
export const MAX_DATA_BYTES = 32 * 1024;
export const STREAM_WINDOW_BYTES = 256 * 1024;

export function encodeFrame(type: number, stream: number, payload?: Buffer | string): Buffer {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload);
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(stream >>> 0, 1);
  body.copy(out, 5);
  return out;
}

export function decodeFrame(
  data: Buffer,
): { type: number; stream: number; payload: Buffer } | null {
  if (data.length < 5) return null;
  const type = data.readUInt8(0);
  if (type < FRAME_OPEN || type > FRAME_CLOSE) return null;
  const payload = data.subarray(5);
  if (type === FRAME_DATA && payload.length > MAX_DATA_BYTES) return null;
  return { type, stream: data.readUInt32BE(1), payload };
}

export interface HostRule {
  host: string;
  port: number | null;
}

/** `host:port`; host exact, `*.suffix` or `*`; port a number or `*`. */
export function parseHostRule(entry: string): HostRule | null {
  const at = entry.lastIndexOf(':');
  if (at <= 0) return null;
  let host = entry.slice(0, at).toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const portText = entry.slice(at + 1);
  let port: number | null = null;
  if (portText !== '*') {
    port = Number(portText);
    if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65535) return null;
  }
  if (!host || /\s/.test(host)) return null;
  return { host, port };
}

export function ruleMatches(rule: HostRule, host: string, port: number): boolean {
  if (rule.port !== null && rule.port !== port) return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (rule.host === '*') return true;
  if (rule.host.startsWith('*.')) return h.endsWith(rule.host.slice(1));
  return rule.host === h;
}

export function parseTarget(text: string): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(text) ?? /^([^:[\]]+):(\d{1,5})$/.exec(text);
  if (!m) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { host: m[1].toLowerCase(), port } : null;
}

export interface TunnelClientOptions {
  /** e.g. https://hub.example.com */
  hubUrl: string;
  tunnelId: string;
  apiKey: string;
  /** What this client will dial; anything else is refused. */
  allow: HostRule[];
  log?: (line: string) => void;
}

interface Stream {
  socket: net.Socket;
  /** DATA sent to the Hub and not yet acknowledged. */
  inFlight: number;
  /** Read from the target, waiting for window room; the socket is paused while any wait. */
  pending: Buffer[];
  /** The target finished sending: an empty DATA follows once `pending` has gone out. */
  ended: boolean;
  /** That empty DATA was sent. */
  sentEnd: boolean;
  /** The phone's side finished sending (an empty DATA arrived). */
  peerEnded: boolean;
  /** The target's socket is gone altogether. */
  closed: boolean;
  finish: (why: string) => void;
}

/** Thrown when the Hub refuses the client for good (no such tunnel, not its owner, closed). */
export class TunnelRefused extends Error {
  constructor(readonly status: number) {
    super(`the Hub refused the tunnel client (HTTP ${status})`);
  }
}

export function connectUrl(hubUrl: string, tunnelId: string): string {
  const base = new URL(hubUrl);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  base.pathname = `/xenon/api/v1/network-tunnels/${encodeURIComponent(tunnelId)}/connect`;
  base.search = '';
  return base.toString();
}

export class TunnelClient {
  private ws: WebSocket | null = null;
  private readonly streams = new Map<number, Stream>();
  private readonly log: (line: string) => void;

  constructor(private readonly opts: TunnelClientOptions) {
    this.log = opts.log ?? (() => undefined);
  }

  /** Resolves once attached; rejects with TunnelRefused, or another error to retry. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(connectUrl(this.opts.hubUrl, this.opts.tunnelId), {
        headers: { 'X-Xenon-API-Key': this.opts.apiKey },
      });
      this.ws = ws;
      ws.on('unexpected-response', (_req, res) => {
        const status = res.statusCode ?? 0;
        reject(
          status >= 400 && status < 500 && status !== 409
            ? new TunnelRefused(status)
            : new Error(`HTTP ${status}`),
        );
        ws.terminate();
      });
      ws.on('open', () => resolve());
      ws.on('error', (err) => reject(err));
      ws.on('message', (data, isBinary) => {
        if (isBinary) this.onFrame(data as Buffer);
      });
      ws.on('close', () => {
        for (const id of [...this.streams.keys()]) this.drop(id);
      });
    });
  }

  /** Resolves when the connection to the Hub ends. */
  closed(): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => ws.once('close', () => resolve()));
  }

  close(): void {
    this.ws?.close(1000, 'client stopping');
  }

  private send(type: number, stream: number, payload?: Buffer | string): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(encodeFrame(type, stream, payload));
  }

  /** The phone's side ended: let what was written reach the target, then let go of it. */
  private drop(id: number): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.streams.delete(id);
    stream.socket.end();
    setTimeout(() => stream.socket.destroy(), 5_000).unref();
  }

  private onFrame(data: Buffer): void {
    const frame = decodeFrame(data);
    if (!frame) return;
    const { type, stream: id, payload } = frame;
    if (type === FRAME_OPEN) return this.open(id, payload.toString('utf8'));
    const stream = this.streams.get(id);
    if (!stream) return;
    if (type === FRAME_DATA && payload.length === 0) {
      // The phone will send no more; the target may still answer (a half-close).
      stream.peerEnded = true;
      stream.socket.end();
      if (stream.sentEnd || stream.closed) stream.finish('');
    } else if (type === FRAME_DATA) {
      stream.socket.write(payload, () => {
        const ack = Buffer.alloc(4);
        ack.writeUInt32BE(payload.length, 0);
        this.send(FRAME_ACK, id, ack);
      });
    } else if (type === FRAME_ACK && payload.length === 4) {
      stream.inFlight = Math.max(0, stream.inFlight - payload.readUInt32BE(0));
      this.flush(id, stream);
    } else if (type === FRAME_CLOSE) {
      this.drop(id);
    }
  }

  /** Send what fits in the stream's window; pause the target while anything is left. */
  private flush(id: number, stream: Stream): void {
    while (stream.pending.length > 0) {
      const room = Math.min(MAX_DATA_BYTES, STREAM_WINDOW_BYTES - stream.inFlight);
      if (room <= 0) break;
      const head = stream.pending[0];
      const part = head.subarray(0, room);
      if (part.length === head.length) stream.pending.shift();
      else stream.pending[0] = head.subarray(part.length);
      stream.inFlight += part.length;
      this.send(FRAME_DATA, id, part);
    }
    if (stream.pending.length > 0) return void stream.socket.pause();
    if (stream.closed) return stream.finish('');
    if (stream.ended && !stream.sentEnd) {
      stream.sentEnd = true;
      this.send(FRAME_DATA, id);
      if (stream.peerEnded) stream.finish('');
      return;
    }
    if (!stream.ended) stream.socket.resume();
  }

  private open(id: number, text: string): void {
    const target = parseTarget(text);
    if (this.streams.has(id)) return this.send(FRAME_CLOSE, id, 'stream id in use');
    if (!target || !this.opts.allow.some((r) => ruleMatches(r, target.host, target.port))) {
      this.log(`refused ${text}: not on this client's --allow list`);
      return this.send(FRAME_CLOSE, id, 'not allowed by the tunnel client');
    }
    const socket = net.connect({ host: target.host, port: target.port, allowHalfOpen: true });
    const stream: Stream = {
      socket,
      inFlight: 0,
      pending: [],
      ended: false,
      sentEnd: false,
      peerEnded: false,
      closed: false,
      finish: () => {},
    };
    this.streams.set(id, stream);
    let opened = false;
    socket.setNoDelay(true);
    socket.once('connect', () => {
      opened = true;
      this.log(`open ${text}`);
      this.send(FRAME_OPENED, id);
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.streams.get(id) !== stream) return;
      stream.pending.push(chunk);
      this.flush(id, stream);
    });
    const end = (why: string) => {
      if (this.streams.get(id) !== stream) return;
      this.streams.delete(id);
      this.send(FRAME_CLOSE, id, opened ? '' : why);
      socket.destroy();
    };
    stream.finish = end;
    socket.on('end', () => {
      stream.ended = true;
      this.flush(id, stream);
    });
    socket.on('close', () => {
      // Bytes still waiting for window room are sent before the CLOSE.
      stream.closed = true;
      stream.ended = true;
      this.flush(id, stream);
    });
    socket.on('error', (err) => {
      this.log(`${text}: ${err.message}`);
      end(`could not reach ${text}: ${(err as NodeJS.ErrnoException).code ?? err.message}`);
    });
  }
}
