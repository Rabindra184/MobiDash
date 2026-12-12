import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Credential } from '../auth/credentials';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
import { can, type Principal } from '../auth/principal';
import { safeEqual } from '../auth/secrets';
import {
  mayActOnSession,
  SESSION_OWNED_BY_ANOTHER,
  type SessionCreator,
} from '../auth/sessionOwnership';
import { deviceSupports, type CapabilitiesOf } from '../device/capabilities';
import type { LeaseService } from '../lease/LeaseService';
import { CommandError, hashCredential, type NodeGateway } from '../node-gateway/NodeGateway';
import {
  admitNodeChannel,
  certificateMatchesPin,
  refuseUpgrade,
  type NodeChannelMode,
} from '../node-gateway/NodeTls';
import { claimUpgrade } from '../http/upgradeClaim';

const log = createLogger('DeviceLogService');

export const LOGS_OPEN_COMMAND = 'device.logs.open';
const LOGS_CLOSE_COMMAND = 'device.logs.close';
const LEVELS = ['V', 'D', 'I', 'W', 'E', 'F'] as const;
export type LogLevel = (typeof LEVELS)[number];
const PROCESS = /^[A-Za-z0-9._:+\- ]{1,128}$/;
const MAX_CONTAINS = 200;
/** Records held for a view between the Node's first frame and the viewer being attached. */
const MAX_PENDING = 2_000;

/** What a live view shows; checked on the Node, so a quiet filter costs nothing upstream. */
export interface LogFilter {
  minLevel?: LogLevel;
  /** An Android package or iOS process name. */
  process?: string;
  /** Text the tag or message must contain, case-insensitive. */
  contains?: string;
}

/** One line of the viewer's stream (`application/x-ndjson`). */
export type LiveLogEvent =
  | { type: 'status'; state: 'streaming'; source: string }
  | { type: 'records'; records: nodeProtocol.LogRecord[]; dropped: number }
  | { type: 'ping' }
  | { type: 'ended'; reason: string };

/** Where a view's events go. `send` returns false when the viewer is too far behind. */
export interface LiveLogSink {
  send(event: LiveLogEvent): boolean;
  close(): void;
}

/** A refusal with the HTTP status the router answers and a stable code. */
export class DeviceLogError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DeviceLogError';
  }
}

export interface DeviceLogServiceOptions {
  db: any;
  sessions: { creatorOf(sessionId: string, orgId: string): Promise<SessionCreator | null> };
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  /** Re-resolves a viewer's credential, so a revoked key or ended sign-in stops its view. */
  resolver: Pick<PrincipalResolver, 'resolve'>;
  capabilitiesOf?: CapabilitiesOf;
  audit?: AuditSink;
  /** How long the Node has to start reading and open its log channel. */
  openTimeoutMs?: number;
  /** How often a view's lease and credential are checked again. */
  recheckMs?: number;
  /** Views one session may have open at once (the Node allows four per device). */
  maxPerSession?: number;
  /** How often the viewer is sent a `ping`, so proxies keep a quiet view open. */
  pingMs?: number;
}

interface View {
  id: string;
  orgId: string;
  sessionId: string;
  deviceId: string;
  udid: string;
  nodeId: string;
  fencingToken: bigint;
  principal: Principal;
  creator: SessionCreator;
  credential: Credential | null;
  channel: WebSocket | null;
  /** Records from the Node before the viewer is attached. */
  pending: LiveLogEvent[];
  sink: LiveLogSink | null;
  source: string;
  timers: NodeJS.Timeout[];
  checking: boolean;
  ended: boolean;
  connected: Promise<void>;
  markConnected: () => void;
}

/** A view the router has opened; `start` attaches the viewer, `close` ends it. */
export interface LiveView {
  readonly source: string;
  start(sink: LiveLogSink): void;
  close(reason: string): void;
}

/**
 * Live device logs of a session (ADR-0029, DBG-004/005). The Node reads logcat or the iPhone's
 * syslog, filters it, and sends it over a log channel it opens (`/ws/nodes/logs/:id`); the Hub
 * passes it to the viewer. Logs carry tokens and personal data from the app under test, so a view
 * is bound to the session's lease like input is: it needs `devices:control`, the session's
 * creator (or a role that acts on others' sessions), and the lease still held, checked again
 * every `recheckMs`. It ends with the lease. Lines are never stored, logged or audited.
 */
export class DeviceLogService {
  private readonly views = new Map<string, View>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly listeners: Array<[http.Server, (...args: any[]) => void]> = [];
  private mtls = false;
  private readonly openTimeoutMs: number;
  private readonly recheckMs: number;
  private readonly maxPerSession: number;
  private readonly pingMs: number;

  constructor(private readonly options: DeviceLogServiceOptions) {
    this.openTimeoutMs = options.openTimeoutMs ?? 15_000;
    this.recheckMs = options.recheckMs ?? 2_000;
    this.maxPerSession = options.maxPerSession ?? 3;
    this.pingMs = options.pingMs ?? 15_000;
  }

  /** Serve log channels on `server`, or with `nodeServer` (ADR-0016) there only. */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, nodeServer ? 'closed' : 'plain');
    if (nodeServer) this.listen(nodeServer, 'mtls');
  }

  private listen(server: http.Server, mode: NodeChannelMode): void {
    const handler = (req: http.IncomingMessage, socket: any, head: Buffer) => {
      const path = (req.url ?? '').split('?')[0];
      if (!path.startsWith(nodeProtocol.NODE_LOGS_WS_PREFIX)) return;
      claimUpgrade(req);
      let id: string;
      try {
        id = decodeURIComponent(path.slice(nodeProtocol.NODE_LOGS_WS_PREFIX.length));
      } catch {
        return refuseUpgrade(socket, 400, 'Bad Request');
      }
      const admitted = admitNodeChannel(req, socket, mode);
      if (!admitted) return;
      void this.acceptChannel(req, socket, head, id, admitted.certificateSha256);
    };
    server.on('upgrade', handler);
    this.listeners.push([server, handler]);
  }

  async close(): Promise<void> {
    for (const [server, handler] of this.listeners.splice(0)) server.off('upgrade', handler);
    for (const view of [...this.views.values()]) this.end(view, 'hub shutting down');
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  /** Views open now, for tests and diagnostics. */
  openViews(): { sessionId: string; udid: string; connected: boolean }[] {
    return [...this.views.values()].map((v) => ({
      sessionId: v.sessionId,
      udid: v.udid,
      connected: v.channel !== null,
    }));
  }

  /**
   * Open a live view of the session's device log. Resolves once the Node is reading and its log
   * channel is connected; records that arrive before `start` are held (up to a limit).
   */
  async open(
    p: Principal,
    sessionId: string,
    filter: LogFilter,
    credential: Credential | null,
  ): Promise<LiveView> {
    const { sessions, leases, gateway, capabilitiesOf, audit } = this.options;
    checkFilter(filter);
    const creator = await sessions.creatorOf(sessionId, p.orgId);
    if (!creator) throw new DeviceLogError(404, 'unknown_session', 'unknown session');
    if (!mayActOnSession(p, creator)) {
      throw new DeviceLogError(403, 'forbidden', SESSION_OWNED_BY_ANOTHER);
    }
    const held = await leases.findActiveByOwner(p.orgId, { type: 'session', id: sessionId });
    if (!held) throw new DeviceLogError(409, 'lease_not_held', 'the session holds no device');
    const { lease, device } = held;
    const event = {
      orgId: p.orgId,
      action: 'session.device_log_view' as const,
      actor: actorOf(p),
      target: { type: 'session', id: sessionId },
      // The level and process only: the text filter is whatever the viewer typed.
      detail: {
        deviceId: device.id,
        udid: device.udid,
        minLevel: filter.minLevel ?? null,
        process: filter.process ?? null,
      },
    };
    const refuse = async (error: DeviceLogError): Promise<never> => {
      await audit?.record({ ...event, outcome: 'failure', reason: error.message });
      throw error;
    };
    const nodeId = device.nodeId;
    if (!nodeId || !gateway.isConnected(nodeId)) {
      return refuse(new DeviceLogError(503, 'node_offline', "the device's Node is not connected"));
    }
    if (!gateway.supports(nodeId, LOGS_OPEN_COMMAND)) {
      return refuse(
        new DeviceLogError(501, 'not_supported_by_node', 'the Node does not stream device logs'),
      );
    }
    if (capabilitiesOf && !deviceSupports(await capabilitiesOf(device.id), LOGS_OPEN_COMMAND)) {
      return refuse(new DeviceLogError(501, 'unsupported', 'this device does not stream its log'));
    }
    const mine = [...this.views.values()].filter((v) => v.sessionId === sessionId).length;
    if (mine >= this.maxPerSession) {
      return refuse(
        new DeviceLogError(
          429,
          'too_many_views',
          `this session already has ${this.maxPerSession} live logs open`,
        ),
      );
    }

    let markConnected!: () => void;
    const connected = new Promise<void>((resolve) => (markConnected = resolve));
    const view: View = {
      id: randomUUID(),
      orgId: p.orgId,
      sessionId,
      deviceId: device.id,
      udid: device.udid,
      nodeId,
      fencingToken: lease.fencingToken,
      principal: p,
      creator,
      credential,
      channel: null,
      pending: [],
      sink: null,
      source: '',
      timers: [],
      checking: false,
      ended: false,
      connected,
      markConnected,
    };
    this.views.set(view.id, view);
    try {
      const result = await gateway.sendCommand(nodeId, {
        commandType: LOGS_OPEN_COMMAND,
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: this.openTimeoutMs,
        params: {
          stream_id: view.id,
          ...(filter.minLevel ? { min_level: filter.minLevel } : {}),
          ...(filter.process ? { process: filter.process } : {}),
          ...(filter.contains ? { contains: filter.contains } : {}),
        },
      });
      view.source = typeof result.source === 'string' ? result.source : '';
      // The Node opens its channel before it answers; the upgrade may still be in flight here.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), this.openTimeoutMs);
      });
      const outcome = await Promise.race([connected.then(() => 'ok' as const), late]);
      clearTimeout(timer);
      if (outcome === 'late') {
        throw new DeviceLogError(504, 'node_timeout', 'the Node did not open its log channel');
      }
      if (view.ended) throw new DeviceLogError(502, 'logs_failed', 'the device log ended');
    } catch (err) {
      this.end(view, 'could not start');
      return refuse(err instanceof DeviceLogError ? err : commandError(err));
    }
    await audit?.record({ ...event, outcome: 'success' });
    const recheck = setInterval(() => {
      if (view.checking) return;
      void this.recheck(view).catch(() => undefined);
    }, this.recheckMs);
    recheck.unref();
    const ping = setInterval(() => this.deliver(view, { type: 'ping' }), this.pingMs);
    ping.unref();
    view.timers.push(recheck, ping);
    return {
      source: view.source,
      start: (sink) => {
        if (view.ended) {
          sink.send({ type: 'ended', reason: 'the device log ended' });
          sink.close();
          return;
        }
        view.sink = sink;
        sink.send({ type: 'status', state: 'streaming', source: view.source });
        for (const e of view.pending.splice(0)) this.deliver(view, e);
      },
      close: (reason) => this.end(view, reason),
    };
  }

  /** The lease must still be the session's on this device, and the viewer still allowed. */
  private async recheck(view: View): Promise<void> {
    if (view.ended) return;
    view.checking = true;
    try {
      const held = await this.options.leases.findActiveByOwner(view.orgId, {
        type: 'session',
        id: view.sessionId,
      });
      if (
        !held ||
        held.device.id !== view.deviceId ||
        held.lease.fencingToken !== view.fencingToken
      ) {
        return this.end(view, 'the session no longer holds the device');
      }
      let principal: Principal | null;
      try {
        principal = await this.options.resolver.resolve(view.credential);
      } catch (err) {
        // A transient failure keeps the view; only a credential that stops resolving ends it.
        log.warn(`Could not re-check a log viewer's credential: ${(err as Error)?.message}`);
        return;
      }
      if (
        !principal ||
        principal.orgId !== view.orgId ||
        principal.actor.id !== view.principal.actor.id ||
        !can(principal, 'devices:control') ||
        !mayActOnSession(principal, view.creator)
      ) {
        return this.end(view, 'no longer allowed to view this log');
      }
      view.principal = principal;
    } finally {
      view.checking = false;
    }
  }

  private deliver(view: View, event: LiveLogEvent): void {
    if (view.ended) return;
    if (!view.sink) {
      if (event.type !== 'records') return;
      const held = view.pending.reduce(
        (n, e) => n + (e.type === 'records' ? e.records.length : 0),
        0,
      );
      if (held + event.records.length <= MAX_PENDING) view.pending.push(event);
      return;
    }
    if (!view.sink.send(event)) this.end(view, 'viewer too slow');
  }

  /** End a view: tell the Node, close its channel, tell the viewer why. */
  private end(view: View, reason: string): void {
    if (view.ended) return;
    view.ended = true;
    this.views.delete(view.id);
    for (const t of view.timers) clearInterval(t);
    void this.options.gateway
      .sendCommand(view.nodeId, {
        commandType: LOGS_CLOSE_COMMAND,
        deviceUdid: view.udid,
        fencingToken: 0n,
        timeoutMs: 5_000,
        params: { stream_id: view.id },
      })
      .catch(() => undefined);
    view.channel?.close(1000, 'view ended');
    view.markConnected();
    if (view.sink) {
      view.sink.send({ type: 'ended', reason });
      view.sink.close();
    }
  }

  // ── Log channel from the Node ──────────────────────────────────────────────

  private async acceptChannel(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    id: string,
    certificateSha256: string | null,
  ): Promise<void> {
    try {
      const nodeId = req.headers['x-xenon-node-id'];
      const credential = req.headers['x-xenon-node-credential'];
      if (typeof nodeId !== 'string' || typeof credential !== 'string') {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      const node = await this.options.db.node.findUnique({ where: { id: nodeId } });
      if (!node?.credentialHash || !safeEqual(hashCredential(credential), node.credentialHash)) {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      if (!certificateMatchesPin(node, certificateSha256, this.mtls)) {
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      const view = this.views.get(id);
      // A Node may only feed a view the Hub asked it for, on one of its own devices.
      if (!view || view.nodeId !== nodeId) return refuseUpgrade(socket, 404, 'Not Found');
      if (view.channel) return refuseUpgrade(socket, 409, 'Conflict');
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onChannel(view, ws));
    } catch (err) {
      log.error(`Log channel ${id} failed: ${(err as Error).message}`);
      refuseUpgrade(socket, 500, 'Internal Server Error');
    }
  }

  private onChannel(view: View, ws: WebSocket): void {
    if (view.ended || view.channel) {
      ws.close(1000, 'view ended');
      return;
    }
    view.channel = ws;
    view.markConnected();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const batch = parseBatch(data.toString());
      if (batch) this.deliver(view, { type: 'records', ...batch });
    });
    ws.on('close', () => {
      if (view.channel === ws) view.channel = null;
      // The Node closes its views when the lease ends, usually before the next re-check: check
      // now, so the viewer is told the lease ended rather than that the log did.
      void this.recheck(view)
        .catch(() => undefined)
        .finally(() => this.end(view, 'the device log ended'));
    });
    ws.on('error', (err) => log.warn(`Log channel for ${view.udid}: ${err.message}`));
  }
}

/** A Node's frame, with only the fields the viewer is promised; null when it is not one. */
export function parseBatch(
  text: string,
): { records: nodeProtocol.LogRecord[]; dropped: number } | null {
  let frame: any;
  try {
    frame = JSON.parse(text);
  } catch {
    return null;
  }
  if (frame?.type !== 'logs.batch' || !Array.isArray(frame.records)) return null;
  const records: nodeProtocol.LogRecord[] = [];
  for (const r of frame.records.slice(0, 1000)) {
    if (
      !r ||
      typeof r.ts !== 'number' ||
      !LEVELS.includes(r.level) ||
      typeof r.tag !== 'string' ||
      typeof r.message !== 'string'
    ) {
      continue;
    }
    records.push({
      ts: r.ts,
      level: r.level,
      tag: r.tag.slice(0, 256),
      pid: Number.isInteger(r.pid) && r.pid >= 0 ? r.pid : 0,
      ...(typeof r.process === 'string' ? { process: r.process.slice(0, 256) } : {}),
      message: r.message.slice(0, 8192),
    });
  }
  const dropped = Number.isInteger(frame.dropped) && frame.dropped > 0 ? frame.dropped : 0;
  return { records, dropped };
}

/** Throws a 400 for a filter the Node would refuse. */
export function checkFilter(filter: LogFilter): void {
  if (filter.minLevel !== undefined && !LEVELS.includes(filter.minLevel)) {
    throw new DeviceLogError(400, 'invalid_filter', 'level must be one of V, D, I, W, E, F');
  }
  if (filter.process !== undefined && !PROCESS.test(filter.process)) {
    throw new DeviceLogError(400, 'invalid_filter', 'process must be a package or process name');
  }
  if (filter.contains !== undefined && [...filter.contains].length > MAX_CONTAINS) {
    throw new DeviceLogError(
      400,
      'invalid_filter',
      `contains is longer than ${MAX_CONTAINS} characters`,
    );
  }
}

/** The filter from a request's query: `level`, `process`, `contains`; blanks count as unset. */
export function filterFromQuery(query: Record<string, unknown>): LogFilter {
  const text = (name: string): string | undefined => {
    const v = query[name];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') {
      throw new DeviceLogError(400, 'invalid_filter', `${name} must be given once`);
    }
    return v.trim() === '' ? undefined : v.trim();
  };
  const level = text('level')?.toUpperCase();
  const filter: LogFilter = {
    ...(level ? { minLevel: level as LogLevel } : {}),
    ...(text('process') ? { process: text('process') } : {}),
    ...(text('contains') ? { contains: text('contains') } : {}),
  };
  checkFilter(filter);
  return filter;
}

/** The Node's error codes that say something about the request or the device. */
const NODE_CODE_STATUS: Record<string, number> = {
  unsupported: 501,
  lease_not_current: 409,
  unknown_device: 409,
  too_many_streams: 429,
  invalid_params: 400,
  logs_failed: 502,
};

function commandError(err: unknown): DeviceLogError {
  if (!(err instanceof CommandError)) {
    return new DeviceLogError(500, 'internal_error', 'internal error');
  }
  switch (err.code) {
    case 'failed': {
      const code = err.nodeCode ?? 'failed';
      const message = err.message.replace(/^[^:]+:\s*/, '');
      return new DeviceLogError(NODE_CODE_STATUS[code] ?? 502, code, message);
    }
    case 'rejected':
      return new DeviceLogError(409, 'rejected_by_node', err.message);
    case 'node_offline':
      return new DeviceLogError(503, 'node_offline', err.message);
    default:
      return new DeviceLogError(504, err.code, err.message);
  }
}
