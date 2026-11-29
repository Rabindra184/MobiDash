/**
 * Sends a raw WebSocket upgrade request (any request target, absolute form and dot segments
 * included, which a WebSocket client would normalise away) and reports the status line the Hub
 * answered with, 'closed' when it closed without one, or 'still open' after `waitMs`.
 */
import net from 'net';
import tls from 'tls';

export const UPGRADE_PROBE_PATHS = [
  '/socket.io/?EIO=4&transport=websocket',
  '/no-such-channel',
  '/ws/nodes/',
  '/ws/nodes/media/../x',
  '/ws/nodes/media/%2e%2e/x',
  '/ws/nodes/x/../media/a',
  'http://hub/ws/nodes',
  'http://hub/ws/nodes/tunnel/a',
  'http://hub/nope',
  '/xenon/api/v1/network-tunnels/t/connect/../connect',
];

export function rawUpgrade(
  port: number,
  target: string,
  opts: { tls?: boolean; waitMs?: number } = {},
): Promise<string> {
  return new Promise((resolve) => {
    const request =
      `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n` +
      'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
    const socket: net.Socket = opts.tls
      ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () =>
          socket.write(request),
        )
      : net.connect(port, '127.0.0.1', () => socket.write(request));
    let answer = '';
    let done = false;
    const finish = (v: string) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    socket.on('data', (d) => (answer += d.toString()));
    socket.on('error', () => undefined);
    socket.on('close', () => finish(answer.split('\r\n')[0] || 'closed'));
    socket.setTimeout(opts.waitMs ?? 1_000, () => {
      finish('still open');
      socket.destroy();
    });
  });
}
