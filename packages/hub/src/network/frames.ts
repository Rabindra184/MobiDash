/**
 * Relay frames of a private-network tunnel (ADR-0025), the same on the Node's channel and on the
 * tester client's socket: `[type u8][stream u32 BE][payload]`, one per binary WebSocket message.
 * The opener of a stream (the Node) sends OPEN; the dialer (the tester's client) answers OPENED or
 * CLOSE. Either side sends DATA, ACK (bytes it has written onward, as a u32) and CLOSE.
 */

export const FRAME_OPEN = 1;
export const FRAME_OPENED = 2;
export const FRAME_DATA = 3;
export const FRAME_ACK = 4;
export const FRAME_CLOSE = 5;

export type FrameType =
  | typeof FRAME_OPEN
  | typeof FRAME_OPENED
  | typeof FRAME_DATA
  | typeof FRAME_ACK
  | typeof FRAME_CLOSE;

export const FRAME_HEADER_BYTES = 5;
/** Largest DATA payload a sender may put in one frame. */
export const MAX_DATA_BYTES = 32 * 1024;
/** Unacknowledged DATA a sender may have in flight per stream. */
export const STREAM_WINDOW_BYTES = 256 * 1024;
/** Open streams one session's channel may have. */
export const MAX_STREAMS_PER_CHANNEL = 256;
/** Allowlist entries per tunnel. */
export const MAX_HOST_ENTRIES = 64;

export interface Frame {
  type: FrameType;
  stream: number;
  payload: Buffer;
}

export function encodeFrame(type: FrameType, stream: number, payload?: Buffer | string): Buffer {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : payload;
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(stream >>> 0, 1);
  body.copy(out, FRAME_HEADER_BYTES);
  return out;
}

/** Null for anything that is not a well-formed frame of a known type. */
export function decodeFrame(data: Buffer): Frame | null {
  if (data.length < FRAME_HEADER_BYTES) return null;
  const type = data.readUInt8(0);
  if (type < FRAME_OPEN || type > FRAME_CLOSE) return null;
  const payload = data.subarray(FRAME_HEADER_BYTES);
  if (type === FRAME_DATA && payload.length > MAX_DATA_BYTES) return null;
  if (type === FRAME_ACK && payload.length !== 4) return null;
  if (type === FRAME_OPEN && (payload.length === 0 || payload.length > 300)) return null;
  return { type: type as FrameType, stream: data.readUInt32BE(1), payload };
}

export interface Target {
  host: string;
  port: number;
}

const HOST_LABELS = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;
const IPV6 = /^[0-9a-f:.]+$/;

function validHost(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (host.includes(':')) return IPV6.test(host);
  return HOST_LABELS.test(host);
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** `host:port` or `[v6]:port`, lower-cased; null when malformed. */
export function parseTarget(text: string): Target | null {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(text) ?? /^([^:[\]]+):(\d{1,5})$/.exec(text);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/\.$/, '');
  const port = Number(m[2]);
  return validHost(host) && validPort(port) ? { host, port } : null;
}

export interface HostRule {
  /** Exact host, `*.suffix` or `*`. */
  host: string;
  /** null matches any port. */
  port: number | null;
}

/**
 * One allowlist entry: `host:port`, where host is exact, `*.suffix` or `*`, and port is a number or
 * `*`. Returns the canonical text, or null when malformed.
 */
export function parseHostRule(entry: unknown): HostRule | null {
  if (typeof entry !== 'string' || entry.length > 300) return null;
  const at = entry.lastIndexOf(':');
  if (at <= 0) return null;
  let host = entry.slice(0, at).toLowerCase();
  const portText = entry.slice(at + 1);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  let port: number | null;
  if (portText === '*') port = null;
  else if (/^\d{1,5}$/.test(portText) && validPort(Number(portText))) port = Number(portText);
  else return null;
  if (host === '*') return { host, port };
  if (host.startsWith('*.')) return validHost(host.slice(2)) ? { host, port } : null;
  return validHost(host) ? { host, port } : null;
}

export function formatHostRule(rule: HostRule): string {
  const host = rule.host.includes(':') ? `[${rule.host}]` : rule.host;
  return `${host}:${rule.port ?? '*'}`;
}

export function ruleMatches(rule: HostRule, target: Target): boolean {
  if (rule.port !== null && rule.port !== target.port) return false;
  if (rule.host === '*') return true;
  if (rule.host.startsWith('*.')) return target.host.endsWith(rule.host.slice(1));
  return rule.host === target.host;
}

/** Whether a tunnel whose allowlist is `hosts` (canonical entries) lets `target` through. */
export function hostAllowed(hosts: readonly string[], target: Target): boolean {
  return hosts.some((entry) => {
    const rule = parseHostRule(entry);
    return rule !== null && ruleMatches(rule, target);
  });
}

/** The phone's `localhost:<port>` reaches the tester's `localhost:<port>`. */
export function localTarget(port: number): Target {
  return { host: 'localhost', port };
}
