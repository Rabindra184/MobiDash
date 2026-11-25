import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon/core';
import { NETWORK_TUNNEL_CAPABILITY, type NodeGateway } from '../node-gateway/NodeGateway';
import { safeEqual } from '../auth/secrets';
import { hashCredential } from '../node-gateway/NodeGateway';
import {
  admitNodeChannel,
  certificateMatchesPin,
  type NodeChannelMode,
} from '../node-gateway/NodeTls';
import type { AllocatedSession, LeasedSessionService } from '../session/LeasedSessionService';
import { can, type Principal } from '../auth/principal';
import type {
  NetworkTunnelService,
  TunnelRecord,
  UseRefusal,
} from '../network/NetworkTunnelService';
import { hostAllowed, localTarget } from '../network/frames';
import {
  SESSION_OWNED_BY_ANOTHER,
  mayActOnSession,
  type SessionCreator,
} from '../auth/sessionOwnership';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { PoolAccessError, SelectorError } from '../device/selection';

const log = createLogger('AutomationService');

/** What the WebDriver endpoint answers with: an HTTP status and a JSON-ish body. */
export interface WebDriverReply {
  status: number;
  body: string;
}

export interface AutomationOptions {
  db: any;
  gateway: Pick<NodeGateway, 'sendCommand'> & Partial<Pick<NodeGateway, 'supports'>>;
  /** Private-network tunnels (ADR-0025); without it, sessions asking for one are refused. */
  networkTunnels?: Pick<
    NetworkTunnelService,
    'authorizeUse' | 'openChannel' | 'closeChannel' | 'recordUse' | 'refuseAfterAllocation'
  >;
  sessions: Pick<LeasedSessionService, 'create' | 'renew' | 'end' | 'get'>;
  /** Lease length for an automation session; renewed by every command. */
  leaseTtlMs?: number;
  /** How long a new session may wait for a device. */
  queueTimeoutMs?: number;
  /** Appium start-up plus the Node opening its tunnel. */
  startTimeoutMs?: number;
  /** One WebDriver command, end to end. Appium session creation can take minutes. */
  requestTimeoutMs?: number;
  sweepIntervalMs?: number;
}

interface Tunnel {
  id: string;
  nodeId: string;
  socket: WebSocket | null;
  connected: Promise<void>;
  resolveConnected: () => void;
  rejectConnected: (err: Error) => void;
  nextId: number;
  pending: Map<number, { resolve: (r: WebDriverReply) => void; timer: NodeJS.Timeout }>;
}

interface AutomationSession {
  /** Appium's session id, which the client uses in every URL. */
  appiumId: string;
  /** The v1 session that holds the device's lease. */
  leaseSession: AllocatedSession;
  /** Organisation of the principal that created it; only that organisation can use it. */
  orgId: string;
  /** Who created it: the actor `LeasedSessionService.create` recorded on its session request. */
  creator: SessionCreator;
  tunnel: Tunnel;
  /** The private-network channel this session's Node opened (ADR-0025), if it asked for one. */
  networkChannelId: string | null;
  lastRenewedAt: number;
}

/** What a new session asks of a private-network tunnel (ADR-0025). */
export interface NetworkRequest {
  tunnelId: string;
  /** Phone `localhost` ports forwarded to the tester's `localhost`. */
  ports: number[];
  /** Route the phone's HTTP(S) through the tunnel as a system proxy. */
  proxy: boolean;
}

/** At most this many forwarded ports per session. */
export const MAX_NETWORK_PORTS = 16;

/**
 * `xenon:networkTunnel`, `xenon:networkPorts` and `xenon:networkProxy`, checked for shape only.
 * Null when no tunnel is asked for; a string naming the problem when malformed.
 */
export function networkRequestOf(caps: Record<string, unknown>): NetworkRequest | null | string {
  const tunnelId = caps['xenon:networkTunnel'];
  const ports = caps['xenon:networkPorts'];
  const proxy = caps['xenon:networkProxy'];
  if (tunnelId === undefined || tunnelId === null) {
    return ports !== undefined || proxy !== undefined
      ? 'xenon:networkPorts and xenon:networkProxy need xenon:networkTunnel'
      : null;
  }
  if (typeof tunnelId !== 'string' || tunnelId.length === 0 || tunnelId.length > 100) {
    return 'xenon:networkTunnel must be a tunnel id';
  }
  if (proxy !== undefined && typeof proxy !== 'boolean') {
    return 'xenon:networkProxy must be true or false';
  }
  const list = ports === undefined ? [] : ports;
  if (
    !Array.isArray(list) ||
    list.length > MAX_NETWORK_PORTS ||
    !list.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
  ) {
    return `xenon:networkPorts must be a list of at most ${MAX_NETWORK_PORTS} port numbers`;
  }
  const request = { tunnelId, ports: [...new Set(list as number[])], proxy: proxy !== false };
  if (!request.proxy && request.ports.length === 0) {
    return 'xenon:networkProxy is false and xenon:networkPorts is empty: nothing to route';
  }
  return request;
}

const USE_REFUSALS: Record<UseRefusal, [number, string, (id: string) => string]> = {
  unknown: [400, 'invalid argument', (id) => `Unknown network tunnel ${id}`],
  not_owner: [403, 'session not created', () => 'network tunnel belongs to another user'],
  closed: [400, 'invalid argument', (id) => `Network tunnel ${id} is closed or expired`],
  not_connected: [
    400,
    'session not created',
    (id) => `Network tunnel ${id} has no client attached; start xenon-tunnel first`,
  ],
};

/** WebDriver error body, as clients expect it. */
export function webdriverError(status: number, error: string, message: string): WebDriverReply {
  return { status, body: JSON.stringify({ value: { error, message, stacktrace: '' } }) };
}

const DEFAULT_AUTOMATION: Record<string, string> = { android: 'UiAutomator2', ios: 'XCUITest' };

/** W3C capabilities: alwaysMatch merged with the first firstMatch entry. */
export function mergeCapabilities(body: any): Record<string, unknown> {
  const caps = body?.capabilities ?? {};
  const first =
    Array.isArray(caps.firstMatch) && caps.firstMatch.length > 0 ? caps.firstMatch[0] : {};
  return { ...(caps.alwaysMatch ?? {}), ...first };
}

/**
 * Capabilities a client never chooses. `udid` is the leased device; `webDriverAgentUrl` names the
 * WebDriverAgent the Node started for this session (XEN-051). Taken from a client, either could
 * point Appium at another device or another session's runner on the same Node.
 */
const PINNED_CAPABILITIES = new Set(['udid', 'webdriveragenturl']);

function withoutPinned(caps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(caps)) {
    if (!PINNED_CAPABILITIES.has(key.replace(/^appium:/, '').toLowerCase())) out[key] = value;
  }
  return out;
}

/** The capabilities Appium gets: pinned to the leased device, with a sensible driver. */
export function capabilitiesForDevice(
  requested: Record<string, unknown>,
  device: AllocatedSession['device'],
): Record<string, unknown> {
  const platform = (device.platform ?? '').toLowerCase();
  const caps = withoutPinned(requested);
  // Appium lifts what is inside `appium:options` to the top level, over what is already there.
  const options = caps['appium:options'];
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    caps['appium:options'] = withoutPinned(options as Record<string, unknown>);
  }
  caps['appium:udid'] = device.udid;
  if (!caps['appium:automationName'] && DEFAULT_AUTOMATION[platform]) {
    caps['appium:automationName'] = DEFAULT_AUTOMATION[platform];
  }
  return caps;
}

/**
 * Appium sessions through the Hub. A client opens a WebDriver session at the Hub; the Hub leases
 * a matching device, tells its Node to start Appium for it, and forwards every WebDriver command
 * over a tunnel the Node opens outbound, so the Hub never needs to reach the Node. The device's
 * lease lives as long as the client keeps sending commands.
 */
export class AutomationService {
  private readonly db: any;
  private readonly gateway: AutomationOptions['gateway'];
  private readonly networkTunnels: AutomationOptions['networkTunnels'] | null;
  private readonly sessions: AutomationOptions['sessions'];
  private readonly leaseTtlMs: number;
  private readonly queueTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly active = new Map<string, AutomationSession>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly listeners: Array<[http.Server, (...args: any[]) => void]> = [];
  /** True once tunnels are served on the mutual-TLS Node listener (ADR-0016). */
  private mtls = false;

  private upgradeHandler(mode: NodeChannelMode) {
    return (req: http.IncomingMessage, socket: any, head: Buffer) =>
      this.onUpgrade(req, socket, head, mode);
  }

  private onUpgrade(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    mode: NodeChannelMode,
  ): void {
    const path = (req.url ?? '').split('?')[0];
    if (!path.startsWith(nodeProtocol.NODE_TUNNEL_WS_PREFIX)) return;
    let tunnelId: string;
    try {
      tunnelId = decodeURIComponent(path.slice(nodeProtocol.NODE_TUNNEL_WS_PREFIX.length));
    } catch {
      // A malformed escape must not throw out of the upgrade handler and take the Hub down.
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const admitted = admitNodeChannel(req, socket, mode);
    if (!admitted) return;
    void this.acceptTunnel(req, socket, head, tunnelId, admitted.certificateSha256);
  }

  constructor(options: AutomationOptions) {
    this.db = options.db;
    this.gateway = options.gateway;
    this.networkTunnels = options.networkTunnels ?? null;
    this.sessions = options.sessions;
    this.leaseTtlMs = options.leaseTtlMs ?? 10 * 60_000;
    this.queueTimeoutMs = options.queueTimeoutMs ?? 5 * 60_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 120_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10 * 60_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 15_000;
  }

  /**
   * Serve tunnels on `server`; with `nodeServer` (the mutual-TLS Node listener, ADR-0016) serve
   * them there only, to Nodes with their pinned certificate, and refuse them on `server`.
   */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, nodeServer ? 'closed' : 'plain');
    if (nodeServer) this.listen(nodeServer, 'mtls');
    this.sweepTimer = setInterval(() => void this.sweep(), this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  private listen(server: http.Server, mode: NodeChannelMode): void {
    const handler = this.upgradeHandler(mode);
    server.on('upgrade', handler);
    this.listeners.push([server, handler]);
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const [server, handler] of this.listeners.splice(0)) server.off('upgrade', handler);
    for (const session of [...this.active.values()])
      await this.finish(session, 'hub shutting down', 'failed');
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  activeSessions(): { appiumId: string; udid: string; sessionId: string }[] {
    return [...this.active.values()].map((s) => ({
      appiumId: s.appiumId,
      udid: s.leaseSession.device.udid,
      sessionId: s.leaseSession.sessionId,
    }));
  }

  /** POST /session */
  async newSession(principal: Principal, body: any): Promise<WebDriverReply> {
    const orgId = principal.orgId;
    const requested = mergeCapabilities(body);
    // A tunnel is checked before any device is leased, so a refusal never holds one.
    const network = networkRequestOf(requested);
    if (typeof network === 'string') return webdriverError(400, 'invalid argument', network);
    let tunnel: TunnelRecord | null = null;
    if (network) {
      if (!this.networkTunnels) {
        return webdriverError(400, 'invalid argument', 'This Hub serves no network tunnels');
      }
      if (!can(principal, 'network_tunnels:use')) {
        return webdriverError(403, 'session not created', 'Missing permission network_tunnels:use');
      }
      if (String(requested.platformName ?? '').toLowerCase() === 'ios') {
        return webdriverError(
          400,
          'invalid argument',
          'Network tunnels are not available on iOS (docs/adr/0025-private-network-tunnels.md)',
        );
      }
      const use = await this.networkTunnels.authorizeUse(principal, network.tunnelId);
      if (!use.ok) {
        const [status, error, message] = USE_REFUSALS[use.refusal];
        return webdriverError(status, error, message(network.tunnelId));
      }
      const outside = network.ports.filter((p) => !hostAllowed(use.tunnel.hosts, localTarget(p)));
      if (outside.length > 0) {
        return webdriverError(
          400,
          'invalid argument',
          `xenon:networkPorts ${outside.join(', ')} are not in the tunnel's hosts as localhost:<port>`,
        );
      }
      tunnel = use.tunnel;
    }
    const queueTimeoutMs = Number(requested['xenon:queueTimeoutMs']) || this.queueTimeoutMs;
    let outcome;
    try {
      outcome = await this.sessions.create(principal, requested, {
        ttlMs: this.leaseTtlMs,
        queueTimeoutMs,
        waitMs: queueTimeoutMs,
      });
    } catch (err) {
      if (err instanceof ReservationOwnerError || err instanceof PoolAccessError) {
        return webdriverError(403, 'session not created', err.message);
      }
      if (err instanceof SelectorError) {
        return webdriverError(400, 'invalid argument', err.message);
      }
      throw err;
    }
    if (outcome.status !== 'ALLOCATED') {
      const why =
        outcome.status === 'QUEUED'
          ? `no matching device became free within ${queueTimeoutMs} ms`
          : `${outcome.status.toLowerCase()}: ${'reason' in outcome ? outcome.reason : ''}`;
      if (outcome.status === 'QUEUED')
        await this.sessions.end(outcome.sessionId, orgId, 'no_device');
      return webdriverError(
        500,
        'session not created',
        `Xenon could not allocate a device: ${why}`,
      );
    }

    // The device must be able to serve the tunnel; it never runs silently without it.
    let channel: { channelId: string; connected: Promise<void> } | null = null;
    if (network && tunnel) {
      // Checked again: the queue may have waited minutes, and the tunnel may have closed or lost
      // its client meanwhile.
      const still = await this.networkTunnels!.authorizeUse(principal, tunnel.id);
      if (still.ok) tunnel = still.tunnel;
      const why = !still.ok
        ? `the tunnel is no longer usable (${still.refusal})`
        : (outcome.device.platform ?? '').toLowerCase() !== 'android'
          ? 'network tunnels are served on Android devices only'
          : !this.gateway.supports?.(outcome.device.nodeId, NETWORK_TUNNEL_CAPABILITY)
            ? "the device's Node does not serve network tunnels"
            : null;
      if (why) {
        await this.networkTunnels!.refuseAfterAllocation(principal, tunnel.id, why, {
          sessionId: outcome.sessionId,
          udid: outcome.device.udid,
        });
        await this.sessions.end(outcome.sessionId, orgId, 'network_tunnel_unsupported', 'failed');
        return webdriverError(
          500,
          'session not created',
          `Xenon could not route the tunnel: ${why}`,
        );
      }
      channel = this.networkTunnels!.openChannel({
        tunnel,
        nodeId: outcome.device.nodeId,
        sessionId: outcome.sessionId,
        udid: outcome.device.udid,
      });
    }

    const appiumTunnel = this.openTunnel(outcome.device.nodeId);
    try {
      await this.gateway.sendCommand(outcome.device.nodeId, {
        commandType: 'automation.start',
        deviceUdid: outcome.device.udid,
        fencingToken: BigInt(outcome.fencingToken),
        timeoutMs: this.startTimeoutMs,
        params: {
          tunnel_id: appiumTunnel.id,
          platform: outcome.device.platform,
          ...(channel && network && tunnel
            ? {
                network: {
                  channel_id: channel.channelId,
                  hosts: tunnel.hosts,
                  ports: network.ports,
                  proxy: network.proxy,
                },
              }
            : {}),
        },
      });
      await withTimeout(
        appiumTunnel.connected,
        this.startTimeoutMs,
        'the Node did not open its Appium tunnel',
      );
      if (channel) {
        await withTimeout(
          channel.connected,
          this.startTimeoutMs,
          'the Node did not open its network channel',
        );
      }
    } catch (err) {
      this.closeTunnel(appiumTunnel, (err as Error).message);
      if (channel) {
        this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
        // The Node may have started Appium and changed the phone's proxy: undo both.
        await this.stopOnNode(outcome, appiumTunnel);
      }
      await this.sessions.end(outcome.sessionId, orgId, 'appium_start_failed', 'failed');
      return webdriverError(
        500,
        'session not created',
        `Appium did not start on the device's Node: ${(err as Error).message}`,
      );
    }

    const caps = capabilitiesForDevice(requested, outcome.device);
    const reply = await this.forward(
      appiumTunnel,
      'POST',
      '/session',
      JSON.stringify({
        capabilities: { alwaysMatch: caps, firstMatch: [{}] },
      }),
    );
    const appiumId = sessionIdOf(reply);
    if (!appiumId) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      this.closeTunnel(appiumTunnel, 'appium refused the session');
      await this.stopOnNode(outcome, appiumTunnel);
      await this.sessions.end(outcome.sessionId, orgId, 'appium_session_failed', 'failed');
      return reply.status >= 400
        ? reply
        : webdriverError(500, 'session not created', 'Appium returned no session id');
    }
    this.active.set(appiumId, {
      appiumId,
      leaseSession: outcome,
      orgId,
      creator: { createdByType: principal.actor.type, createdById: principal.actor.id },
      tunnel: appiumTunnel,
      networkChannelId: channel?.channelId ?? null,
      lastRenewedAt: Date.now(),
    });
    if (channel && network && tunnel) {
      await this.networkTunnels!.recordUse(principal, tunnel.id, {
        sessionId: outcome.sessionId,
        udid: outcome.device.udid,
        ports: network.ports.join(','),
        proxy: network.proxy,
      });
    }
    await this.db.session
      .updateMany({
        where: { id: outcome.sessionId },
        data: { sessionCapabilities: reply.body.slice(0, 64_000) },
      })
      .catch(() => undefined);
    log.info(
      `Automation session ${appiumId} on ${outcome.device.udid} (lease ${outcome.sessionId})`,
    );
    return reply;
  }

  /**
   * Any command on an existing session. DELETE /session/:id ends it. Another organisation's
   * session answers 404; someone else's of the same organisation 403, unless the caller's role may
   * act on others' sessions (`auth/sessionOwnership.ts`).
   */
  async command(
    principal: Principal,
    method: 'GET' | 'POST' | 'DELETE',
    appiumId: string,
    rest: string,
    body?: string,
  ): Promise<WebDriverReply> {
    const session = this.active.get(appiumId);
    // Another organisation's session answers exactly like an unknown one.
    if (!session || session.orgId !== principal.orgId) {
      return webdriverError(404, 'invalid session id', `No active session ${appiumId}`);
    }
    // Bound to its creator (org admins and platform admins excepted), checked before the lease is
    // renewed so a refused command never keeps someone else's device leased.
    if (!mayActOnSession(principal, session.creator)) {
      return webdriverError(403, 'unknown error', SESSION_OWNED_BY_ANOTHER);
    }
    // Every command keeps the device's lease alive; at most one renewal every 30 s.
    if (Date.now() - session.lastRenewedAt > 30_000) {
      session.lastRenewedAt = Date.now();
      const renewed = await this.sessions.renew(
        session.leaseSession.sessionId,
        session.orgId,
        this.leaseTtlMs,
      );
      if (!renewed) {
        await this.finish(session, 'lease lost', 'failed');
        return webdriverError(
          404,
          'invalid session id',
          'The device lease for this session has ended',
        );
      }
    }
    const path = `/session/${encodeURIComponent(appiumId)}${rest}`;
    const reply = await this.forward(
      session.tunnel,
      method,
      path,
      method === 'POST' ? (body ?? '{}') : undefined,
    );
    if (method === 'DELETE' && rest === '')
      await this.finish(session, 'ended_by_client', 'success');
    return reply;
  }

  private async finish(session: AutomationSession, reason: string, result: 'success' | 'failed') {
    if (!this.active.delete(session.appiumId)) return;
    if (session.networkChannelId)
      this.networkTunnels?.closeChannel(session.networkChannelId, reason);
    this.closeTunnel(session.tunnel, reason);
    await this.stopOnNode(session.leaseSession, session.tunnel);
    await this.sessions
      .end(session.leaseSession.sessionId, session.orgId, reason, result)
      .catch(() => undefined);
    log.info(`Automation session ${session.appiumId} ended (${reason})`);
  }

  private async stopOnNode(lease: AllocatedSession, tunnel: Tunnel): Promise<void> {
    await this.gateway
      .sendCommand(lease.device.nodeId, {
        commandType: 'automation.stop',
        deviceUdid: lease.device.udid,
        fencingToken: 0n,
        timeoutMs: 15_000,
        params: { tunnel_id: tunnel.id },
      })
      .catch(() => undefined);
  }

  /** End sessions whose lease ran out because the client went quiet or disappeared. */
  private async sweep(): Promise<void> {
    for (const session of [...this.active.values()]) {
      const state = await this.sessions
        .get(session.leaseSession.sessionId, session.orgId)
        .catch(() => null);
      if (state && state.status !== 'ALLOCATED')
        await this.finish(session, 'lease expired', 'failed');
    }
  }

  // ── Tunnels ──────────────────────────────────────────────────────────────

  private openTunnel(nodeId: string): Tunnel {
    let resolveConnected!: () => void;
    let rejectConnected!: (err: Error) => void;
    const connected = new Promise<void>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    connected.catch(() => undefined);
    const tunnel: Tunnel = {
      id: randomUUID(),
      nodeId,
      socket: null,
      connected,
      resolveConnected,
      rejectConnected,
      nextId: 0,
      pending: new Map(),
    };
    this.tunnels.set(tunnel.id, tunnel);
    return tunnel;
  }

  private closeTunnel(tunnel: Tunnel, reason: string): void {
    if (!this.tunnels.delete(tunnel.id)) return;
    tunnel.rejectConnected(new Error(reason));
    for (const [id, pending] of tunnel.pending) {
      clearTimeout(pending.timer);
      pending.resolve(webdriverError(502, 'unknown error', `Device connection closed: ${reason}`));
      tunnel.pending.delete(id);
    }
    tunnel.socket?.close(1000, 'session ended');
  }

  private forward(
    tunnel: Tunnel,
    method: string,
    path: string,
    body?: string,
  ): Promise<WebDriverReply> {
    const socket = tunnel.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(
        webdriverError(502, 'unknown error', 'The device connection is not open'),
      );
    }
    const id = tunnel.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        tunnel.pending.delete(id);
        resolve(
          webdriverError(
            504,
            'timeout',
            `No answer from the device within ${this.requestTimeoutMs} ms`,
          ),
        );
      }, this.requestTimeoutMs);
      tunnel.pending.set(id, { resolve, timer });
      const request: nodeProtocol.TunnelRequest = {
        type: 'http.request',
        id,
        method: method as any,
        path,
      };
      if (body !== undefined) request.body = body;
      socket.send(JSON.stringify(request));
    });
  }

  private refuse(socket: any, status: number, message: string): void {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  private async acceptTunnel(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    tunnelId: string,
    certificateSha256: string | null,
  ) {
    try {
      const nodeId = req.headers['x-xenon-node-id'];
      const credential = req.headers['x-xenon-node-credential'];
      if (typeof nodeId !== 'string' || typeof credential !== 'string')
        return this.refuse(socket, 401, 'Unauthorized');
      const node = await this.db.node.findUnique({ where: { id: nodeId } });
      if (!node?.credentialHash || !safeEqual(hashCredential(credential), node.credentialHash)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      // The certificate pinned for the Node this tunnel claims to be, not just any Node's.
      if (!certificateMatchesPin(node, certificateSha256, this.mtls)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      const tunnel = this.tunnels.get(tunnelId);
      // A Node may only connect a tunnel the Hub asked it for.
      if (!tunnel || tunnel.nodeId !== nodeId) return this.refuse(socket, 404, 'Unknown tunnel');
      if (tunnel.socket) return this.refuse(socket, 409, 'Tunnel already connected');
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        tunnel.socket = ws;
        ws.on('message', (data) => {
          let reply: nodeProtocol.TunnelResponse;
          try {
            reply = JSON.parse(data.toString());
          } catch {
            return;
          }
          const pending = tunnel.pending.get(reply.id);
          if (reply.type !== 'http.response' || !pending) return;
          clearTimeout(pending.timer);
          tunnel.pending.delete(reply.id);
          pending.resolve({ status: reply.status, body: reply.body });
        });
        ws.on('close', () => {
          const session = [...this.active.values()].find((s) => s.tunnel === tunnel);
          if (session) void this.finish(session, 'device connection lost', 'failed');
          else this.closeTunnel(tunnel, 'device connection lost');
        });
        ws.on('error', (err) => log.warn(`Tunnel ${tunnel.id}: ${err.message}`));
        tunnel.resolveConnected();
      });
    } catch (err) {
      log.error(`Tunnel ${tunnelId} failed: ${(err as Error).message}`);
      this.refuse(socket, 500, 'Internal error');
    }
  }
}

function sessionIdOf(reply: WebDriverReply): string | null {
  if (reply.status !== 200) return null;
  try {
    const parsed = JSON.parse(reply.body);
    return parsed?.value?.sessionId ?? parsed?.sessionId ?? null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
