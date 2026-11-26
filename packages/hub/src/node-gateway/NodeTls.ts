import { createHash } from 'crypto';
import * as fs from 'fs';
import type http from 'http';
import https from 'https';
import type { TLSSocket } from 'tls';
import { createLogger, nodeProtocol } from '@xenon/core';
import { safeEqual } from '../auth/secrets';

const log = createLogger('NodeTls');

/**
 * Mutual TLS for Node channels (docs/adr/0016-node-mtls-and-enrollment.md). The Hub serves
 * `/ws/nodes`, `/ws/nodes/media/:id` and `/ws/nodes/tunnel/:id` on a listener of their own that
 * asks every client for a certificate. A Node's certificate is self-signed and pinned: the Hub
 * stores the SHA-256 of the one it presented at enrollment and accepts only that one afterwards.
 * No certificate authority is involved, so the TLS layer accepts any certificate and the pin is
 * checked here, per Node.
 */

export interface NodeTlsConfig {
  /** XENON_NODE_TLS_PORT: where the Node listener listens. */
  port: number;
  /** XENON_NODE_TLS_HOST: the address it binds; all interfaces when unset. */
  host?: string;
  /** XENON_NODE_TLS_CERT / XENON_NODE_TLS_KEY: PEM files of the Hub's server certificate. */
  certFile: string;
  keyFile: string;
}

/** All three of port, certificate and key, or none (mutual TLS off); anything else refuses to start. */
export function parseNodeTlsConfig(env: Record<string, string | undefined>): NodeTlsConfig | null {
  const port = env.XENON_NODE_TLS_PORT?.trim();
  const certFile = env.XENON_NODE_TLS_CERT?.trim();
  const keyFile = env.XENON_NODE_TLS_KEY?.trim();
  if (!port && !certFile && !keyFile) return null;
  if (!port || !certFile || !keyFile) {
    throw new Error(
      'XENON_NODE_TLS_PORT, XENON_NODE_TLS_CERT and XENON_NODE_TLS_KEY must be set together',
    );
  }
  const n = Number(port);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error('XENON_NODE_TLS_PORT must be a port number');
  }
  const host = env.XENON_NODE_TLS_HOST?.trim();
  return { port: n, certFile, keyFile, ...(host ? { host } : {}) };
}

export type CertificateCheck = { ok: true; sha256: string } | { ok: false; reason: string };

/** What `TLSSocket.getPeerCertificate()` returns, as far as the pin needs it. */
export interface PresentedCertificate {
  raw?: Buffer;
  valid_from?: string;
  valid_to?: string;
}

/**
 * The SHA-256 of a presented certificate, if it is one at all and inside its validity period.
 * The TLS layer already proved the client holds its private key; it checked nothing else.
 */
export function checkPeerCertificate(
  cert: PresentedCertificate | null | undefined,
  now: number = Date.now(),
): CertificateCheck {
  if (!cert?.raw || cert.raw.length === 0) return { ok: false, reason: 'no client certificate' };
  const from = Date.parse(cert.valid_from ?? '');
  const to = Date.parse(cert.valid_to ?? '');
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return { ok: false, reason: 'client certificate has no validity period' };
  }
  if (now < from) return { ok: false, reason: 'client certificate is not valid yet' };
  if (now > to) return { ok: false, reason: 'client certificate has expired' };
  return { ok: true, sha256: certificateSha256(cert.raw) };
}

/** How a Node certificate is pinned: SHA-256 of its DER encoding, lowercase hex. */
export function certificateSha256(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex');
}

function peerCertificate(req: http.IncomingMessage): CertificateCheck {
  const socket = req.socket as Partial<TLSSocket>;
  if (typeof socket.getPeerCertificate !== 'function') {
    return { ok: false, reason: 'not a TLS connection' };
  }
  return checkPeerCertificate(socket.getPeerCertificate(false) as PresentedCertificate);
}

/**
 * True for the paths a Node opens: control, media, WebDriver tunnel, network (ADR-0025) and log
 * (ADR-0029).
 */
export function isNodeChannelPath(pathname: string): boolean {
  return (
    pathname === nodeProtocol.NODE_WS_PATH ||
    pathname.startsWith(nodeProtocol.NODE_MEDIA_WS_PREFIX) ||
    pathname.startsWith(nodeProtocol.NODE_TUNNEL_WS_PREFIX) ||
    pathname.startsWith(nodeProtocol.NODE_NET_WS_PREFIX) ||
    pathname.startsWith(nodeProtocol.NODE_LOGS_WS_PREFIX)
  );
}

/**
 * How a listener treats Node channels: `plain` serves them without certificates (mutual TLS
 * off), `mtls` serves them to a client with a usable certificate, `closed` refuses them (the
 * main listener once the Node listener exists).
 */
export type NodeChannelMode = 'plain' | 'mtls' | 'closed';

export function refuseUpgrade(socket: any, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * The one gate in front of every Node channel. Returns the presented certificate's hash (null on
 * a `plain` listener), or null after refusing the upgrade itself.
 */
export function admitNodeChannel(
  req: http.IncomingMessage,
  socket: any,
  mode: NodeChannelMode,
): { certificateSha256: string | null } | null {
  if (mode === 'closed') {
    refuseUpgrade(socket, 403, 'Forbidden');
    return null;
  }
  if (mode === 'plain') return { certificateSha256: null };
  const cert = peerCertificate(req);
  if (!cert.ok) {
    log.warn(`Node channel ${(req.url ?? '').split('?')[0]} refused: ${cert.reason}`);
    refuseUpgrade(socket, 401, 'Unauthorized');
    return null;
  }
  return { certificateSha256: cert.sha256 };
}

/**
 * Whether a Node may use a connection that presented `presented`. A Node with a pin must present
 * exactly that certificate on every listener, so turning mutual TLS off is no way around it. A
 * Node without one is accepted only where certificates are not asked for; the control channel
 * pins one first (see NodeGateway).
 */
export function certificateMatchesPin(
  node: { certificateSha256?: string | null },
  presented: string | null,
  mtls: boolean,
): boolean {
  if (node.certificateSha256) {
    return presented !== null && safeEqual(presented, node.certificateSha256);
  }
  return !mtls;
}

/**
 * The Node listener: TLS that asks every client for a certificate and accepts any (the pin is
 * checked per Node, after the handshake proved the client holds the key). It serves no HTTP and no
 * upgrade but the Node channels, whose handlers the gateway, relay and automation attach.
 */
export function createNodeTlsServer(config: NodeTlsConfig): https.Server {
  const server = https.createServer(
    {
      cert: fs.readFileSync(config.certFile),
      key: fs.readFileSync(config.keyFile),
      requestCert: true,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    },
    (_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('Not found');
    },
  );
  server.on('upgrade', (req: http.IncomingMessage, socket: any) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (!isNodeChannelPath(pathname)) refuseUpgrade(socket, 404, 'Not found');
  });
  server.on('tlsClientError', (err) => log.debug(`Node TLS handshake failed: ${err.message}`));
  return server;
}
