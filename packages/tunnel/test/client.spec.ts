import { expect } from 'chai';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  FRAME_ACK,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_OPENED,
  STREAM_WINDOW_BYTES,
  TunnelClient,
  TunnelRefused,
  connectUrl,
  decodeFrame,
  encodeFrame,
  parseHostRule,
} from '../src/index';

const portOf = (s: { address(): AddressInfo | string | null }) => (s.address() as AddressInfo).port;

describe('xenon-tunnel client', () => {
  let hub: http.Server;
  let wss: WebSocketServer;
  let target: net.Server;
  let peer: WebSocket | null;
  let frames: { type: number; stream: number; payload: Buffer }[];
  let seenKey: string | undefined;
  let client: TunnelClient | null;
  /** Bytes the target sends back to whoever connects. */
  let reply: Buffer;

  beforeEach(async () => {
    frames = [];
    peer = null;
    client = null;
    reply = Buffer.from('pong');
    hub = http.createServer();
    wss = new WebSocketServer({ noServer: true });
    hub.on('upgrade', (req, socket, head) => {
      if (!req.url?.endsWith('/network-tunnels/t1/connect')) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      seenKey = req.headers['x-xenon-api-key'] as string;
      wss.handleUpgrade(req, socket, head, (ws) => {
        peer = ws;
        ws.on('message', (data) => frames.push(decodeFrame(data as Buffer)!));
      });
    });
    target = net.createServer((socket) => {
      socket.once('data', () => socket.end(reply));
    });
    await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  });

  afterEach(async () => {
    client?.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((r) => hub.close(r));
    await new Promise((r) => target.close(r));
  });

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).to.equal(true);
  };

  async function attach(allow: string[]) {
    client = new TunnelClient({
      hubUrl: `http://127.0.0.1:${portOf(hub)}`,
      tunnelId: 't1',
      apiKey: 'xk_test_secret',
      allow: allow.map((a) => parseHostRule(a)!),
    });
    await client.connect();
    await until(() => peer !== null);
  }

  it('builds the connect URL from the Hub URL, wss for https', () => {
    expect(connectUrl('https://hub.example.com/ignored?x=1', 'a b')).to.equal(
      'wss://hub.example.com/xenon/api/v1/network-tunnels/a%20b/connect',
    );
    expect(connectUrl('http://127.0.0.1:4723', 't')).to.equal(
      'ws://127.0.0.1:4723/xenon/api/v1/network-tunnels/t/connect',
    );
  });

  it('sends the key as a header and dials an allowed target', async () => {
    await attach([`127.0.0.1:${portOf(target)}`]);
    expect(seenKey).to.equal('xk_test_secret');
    peer!.send(encodeFrame(FRAME_OPEN, 9, `127.0.0.1:${portOf(target)}`));
    await until(() => frames.some((f) => f.type === FRAME_OPENED && f.stream === 9));
    peer!.send(encodeFrame(FRAME_DATA, 9, 'ping'));
    // The target answered and finished: an empty DATA says so, and the stream stays open
    // (half-closed) until the phone's side finishes too.
    const ended = () => frames.some((f) => f.type === FRAME_DATA && f.payload.length === 0);
    await until(ended);
    expect(frames.some((f) => f.type === FRAME_CLOSE)).to.equal(false);
    peer!.send(encodeFrame(FRAME_DATA, 9));
    await until(() => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 9));
    const data = frames.filter((f) => f.type === FRAME_DATA).map((f) => f.payload.toString());
    expect(data.join('')).to.equal('pong');
    const ack = frames.find((f) => f.type === FRAME_ACK)!;
    expect(ack.payload.readUInt32BE(0)).to.equal(4);
  });

  it('refuses a target that is not on its own allowlist, whatever the Hub asks', async () => {
    await attach(['staging.corp:443']);
    peer!.send(encodeFrame(FRAME_OPEN, 3, `127.0.0.1:${portOf(target)}`));
    await until(() => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 3));
    expect(frames.some((f) => f.type === FRAME_OPENED)).to.equal(false);
    expect(frames.find((f) => f.type === FRAME_CLOSE)!.payload.toString()).to.match(/not allowed/);
  });

  it('never has more than the window unacknowledged, and sends the rest after ACKs', async () => {
    reply = Buffer.alloc(STREAM_WINDOW_BYTES * 2 + 1000, 7);
    await attach([`127.0.0.1:${portOf(target)}`]);
    peer!.send(encodeFrame(FRAME_OPEN, 5, `127.0.0.1:${portOf(target)}`));
    await until(() => frames.some((f) => f.type === FRAME_OPENED));
    peer!.send(encodeFrame(FRAME_DATA, 5, 'go'));
    const sent = () =>
      frames.filter((f) => f.type === FRAME_DATA).reduce((n, f) => n + f.payload.length, 0);
    await until(() => sent() === STREAM_WINDOW_BYTES);
    await new Promise((r) => setTimeout(r, 100));
    expect(sent()).to.equal(STREAM_WINDOW_BYTES);
    // The target has finished, but its end is not sent until everything went out.
    expect(frames.some((f) => f.type === FRAME_DATA && f.payload.length === 0)).to.equal(false);
    const ack = Buffer.alloc(4);
    ack.writeUInt32BE(STREAM_WINDOW_BYTES, 0);
    peer!.send(encodeFrame(FRAME_ACK, 5, ack));
    await until(() => sent() === STREAM_WINDOW_BYTES * 2);
    peer!.send(encodeFrame(FRAME_ACK, 5, ack));
    await until(() => frames.some((f) => f.type === FRAME_DATA && f.payload.length === 0));
    expect(sent()).to.equal(reply.length);
    peer!.send(encodeFrame(FRAME_DATA, 5));
    await until(() => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 5));
  });

  it('gives up for good when the Hub refuses the tunnel', async () => {
    const lost = new TunnelClient({
      hubUrl: `http://127.0.0.1:${portOf(hub)}`,
      tunnelId: 'nope',
      apiKey: 'k',
      allow: [],
    });
    const err = await lost.connect().catch((e) => e);
    expect(err).to.be.instanceOf(TunnelRefused);
    expect(err.status).to.equal(404);
  });
});
