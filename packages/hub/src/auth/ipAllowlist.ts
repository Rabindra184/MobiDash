import * as http from 'http';
import { BlockList, isIP } from 'net';

/**
 * Per-organisation IP allowlists (ADR-0053): which client addresses may act as the organisation's
 * principals. Matching uses Node's `net.BlockList` (IPv4 and IPv6 subnets), never string prefixes.
 */

/** At most this many entries per organisation. */
export const IP_ALLOWLIST_MAX = 100;
/** How long an organisation's list is trusted before it is read again (other Hubs see a change this late). */
export const IP_POLICY_TTL_MS = 10_000;
const LABEL_MAX = 64;

export interface AllowlistEntry {
  /** Normalised `address/prefix`. */
  cidr: string;
  label?: string;
}

/**
 * The address as the allowlist compares it: an IPv4-mapped IPv6 address (`::ffff:10.0.0.1`, what a
 * dual-stack socket reports) as plain IPv4, without an IPv6 zone, lower case. Empty when not an IP.
 */
export function normalizeAddress(raw: string | undefined | null): string {
  if (typeof raw !== 'string') return '';
  let a = raw.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) a = mapped[1];
  return isIP(a) ? a : '';
}

/**
 * One entry: `10.0.0.0/8`, `2001:db8::/32`, or a bare address (a /32 or /128). The host bits must
 * be zero (`10.0.0.1/8` is refused: it is almost always a typo for something narrower or wider).
 */
export function parseCidr(raw: unknown): {
  cidr: string;
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
} {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 64)
    throw new Error('not an address or CIDR');
  const [addrPart, prefixPart, extra] = raw.trim().split('/');
  if (extra !== undefined) throw new Error(`"${raw}" is not an address or CIDR`);
  const address = normalizeAddress(addrPart);
  if (!address) throw new Error(`"${raw}" is not an address or CIDR`);
  const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
  const max = family === 'ipv4' ? 32 : 128;
  let prefix = max;
  if (prefixPart !== undefined) {
    if (!/^\d{1,3}$/.test(prefixPart)) throw new Error(`"${raw}" has a bad prefix length`);
    prefix = Number(prefixPart);
    if (prefix > max) throw new Error(`"${raw}" has a bad prefix length`);
  }
  // Host bits must be zero: the subnet's own address must match only the subnet's start.
  if (prefix < max && !isNetworkAddress(address, prefix, family)) {
    throw new Error(`"${raw}" has host bits set; use the network address`);
  }
  return { cidr: `${address}/${prefix}`, address, prefix, family };
}

function isNetworkAddress(address: string, prefix: number, family: 'ipv4' | 'ipv6'): boolean {
  const bytes = toBytes(address, family);
  for (let bit = prefix; bit < bytes.length * 8; bit++) {
    if (bytes[bit >> 3] & (0x80 >> (bit & 7))) return false;
  }
  return true;
}

function toBytes(address: string, family: 'ipv4' | 'ipv6'): number[] {
  if (family === 'ipv4') return address.split('.').map(Number);
  // Expand `::` and any embedded IPv4 tail into eight groups.
  let a = address;
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (v4) {
    const [p, q, r, s] = v4[1].split('.').map(Number);
    a = a.slice(0, -v4[1].length) + `${((p << 8) | q).toString(16)}:${((r << 8) | s).toString(16)}`;
  }
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out: number[] = [];
  for (const g of groups) {
    const n = parseInt(g || '0', 16);
    out.push(n >> 8, n & 0xff);
  }
  return out;
}

/** Validates and normalises a list as sent by an admin: CIDR strings or `{cidr, label}`. */
export function parseAllowlist(raw: unknown): AllowlistEntry[] {
  if (!Array.isArray(raw)) throw new Error('ipAllowlist must be a list');
  if (raw.length > IP_ALLOWLIST_MAX) {
    throw new Error(`ipAllowlist has at most ${IP_ALLOWLIST_MAX} entries`);
  }
  const seen = new Set<string>();
  const out: AllowlistEntry[] = [];
  for (const item of raw) {
    const cidrRaw = typeof item === 'string' ? item : (item as any)?.cidr;
    const labelRaw = typeof item === 'string' ? undefined : (item as any)?.label;
    const { cidr } = parseCidr(cidrRaw);
    if (labelRaw !== undefined && labelRaw !== null && typeof labelRaw !== 'string') {
      throw new Error('a label must be text');
    }
    const label = typeof labelRaw === 'string' ? labelRaw.trim().slice(0, LABEL_MAX) : '';
    if (seen.has(cidr)) continue;
    seen.add(cidr);
    out.push(label ? { cidr, label } : { cidr });
  }
  return out;
}

/** A matcher for a stored list (entries already validated; a bad stored one is skipped). */
export function matcherOf(entries: AllowlistEntry[]): (address: string | undefined) => boolean {
  const list = new BlockList();
  for (const e of entries) {
    try {
      const { address, prefix, family } = parseCidr(e.cidr);
      list.addSubnet(address, prefix, family);
    } catch {
      // Never stored by the API; skipped rather than widening anything.
    }
  }
  return (raw) => {
    const a = normalizeAddress(raw);
    if (!a) return false;
    return list.check(a, isIP(a) === 4 ? 'ipv4' : 'ipv6');
  };
}

// ── The client's address ───

/** Where an upgrade request's address is kept once the server has worked it out. */
const STAMP = Symbol.for('xenon.clientAddress');

/**
 * The address of the client that sent `req`: what the server stamped on an upgrade request, else
 * Express's `req.ip` (which follows `trust proxy`), else the socket's peer. Normalised.
 */
export function clientAddressOf(req: http.IncomingMessage): string {
  const stamped = (req as any)[STAMP];
  if (typeof stamped === 'string') return stamped;
  const ip = (req as any).ip;
  return normalizeAddress(typeof ip === 'string' ? ip : req.socket?.remoteAddress);
}

/**
 * What Express's `trust proxy` of one hop makes `req.ip`, for a request that never passes through
 * Express (a WebSocket upgrade): the right-most `X-Forwarded-For` entry, the one the nearest proxy
 * appended (the left ones are whatever the client sent), when trusting the proxy; else the socket.
 */
export function addressForUpgrade(req: http.IncomingMessage, trustProxy: boolean): string {
  const socketAddress = normalizeAddress(req.socket?.remoteAddress);
  if (!trustProxy) return socketAddress;
  const raw = req.headers['x-forwarded-for'];
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  if (!header) return socketAddress;
  const parts = header
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return normalizeAddress(parts[parts.length - 1]) || socketAddress;
}

/** Stamps an upgrade request with its client address; the server does it before any channel. */
export function stampUpgradeAddress(req: http.IncomingMessage, trustProxy: boolean): void {
  (req as any)[STAMP] = addressForUpgrade(req, trustProxy);
}

// ── The policy ───

export interface IpPolicy {
  /** Whether `address` may act in `orgId`. A missing address is refused when the list is on. */
  allows(orgId: string, address: string | undefined): Promise<boolean>;
  /** Forgets an organisation's cached list (after a save in this Hub). */
  invalidate(orgId: string): void;
}

/** Reads each organisation's list from `org_security_settings`, cached briefly. */
export class IpAllowlistPolicy implements IpPolicy {
  private readonly cache = new Map<
    string,
    { at: number; match: ((a: string | undefined) => boolean) | null }
  >();

  constructor(
    private readonly db: any,
    private readonly opts: { ttlMs?: number; now?: () => number } = {},
  ) {}

  async allows(orgId: string, address: string | undefined): Promise<boolean> {
    const now = (this.opts.now ?? Date.now)();
    let hit = this.cache.get(orgId);
    if (!hit || now - hit.at >= (this.opts.ttlMs ?? IP_POLICY_TTL_MS)) {
      const row = await this.db.orgSecuritySettings.findUnique({
        where: { organizationId: orgId },
        select: { ipAllowlistEnabled: true, ipAllowlist: true },
      });
      const entries: AllowlistEntry[] = Array.isArray(row?.ipAllowlist) ? row.ipAllowlist : [];
      hit = { at: now, match: row?.ipAllowlistEnabled ? matcherOf(entries) : null };
      // Bounded: a Hub with very many organisations simply reads more often.
      if (this.cache.size >= 10_000) this.cache.clear();
      this.cache.set(orgId, hit);
    }
    return hit.match ? hit.match(address) : true;
  }

  invalidate(orgId: string): void {
    this.cache.delete(orgId);
  }
}
