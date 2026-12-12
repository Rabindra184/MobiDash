import type { TeamVisibility } from '../teams/TeamVisibility';
import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon-device-management/core';
import type { LeaseService } from '../lease/LeaseService';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import { safeEqual } from '../auth/secrets';
import type { PrincipalResolver } from '../auth/PrincipalResolver';
import { extractCredential, type Credential } from '../auth/credentials';
import { actsOnOthersSessions, mayActOnSession } from '../auth/sessionOwnership';
import { originAllowed } from '../auth/origin';
import { can, type Principal } from '../auth/principal';
import { STREAM_KEYFRAME_CAPABILITY, hashCredential } from '../node-gateway/NodeGateway';
import {
  admitNodeChannel,
  certificateMatchesPin,
  type NodeChannelMode,
} from '../node-gateway/NodeTls';

import type { AuditSink } from '../audit/AuditService';
import { actorOf, upgradeIp } from '../audit/context';

import { StreamHealth } from './StreamHealth';
import type { EndCause, StartFailure, StreamHealthSnapshot } from './StreamHealth';
import { recordSlowViewer, recordStreamDropped, recordStreamStart } from '../telemetry/tracing';
import { claimUpgrade } from '../http/upgradeClaim';
import { cacheFrame, gopHasKeyframe } from './gopCache';
const log = createLogger('StreamRelay');

/**
 * Browser viewers connect here: /xenon/api/v1/devices/:udid/screen?session=..., authenticated by a
 * header, the session cookie, or a signed view-only stream token `?token=` (ADR-0015).
 */
const VIEWER_PATH = /^\/xenon\/api\/v1\/devices\/([^/]+)\/screen$/;
/** A viewer this far behind is dropped rather than buffered without bound. */
const MAX_VIEWER_BUFFER_BYTES = 8 * 1024 * 1024;
const LEASE_CHECK_TTL_MS = 2_000;
/** The least time between two keyframe requests on one stream; the Node keeps two seconds. */
const KEYFRAME_REQUEST_INTERVAL_MS = 3_000;
/** Close codes for a viewer whose credential stopped resolving, or that lost access. */
export const VIEWER_CLOSE_UNAUTHORIZED = 4401;
export const VIEWER_CLOSE_FORBIDDEN = 4403;
/** A token viewer's device is on a Node that is not connected: worth trying again. */
export const VIEWER_CLOSE_NODE_OFFLINE = 4409;

export interface StreamRelayOptions {
  db: any;
  gateway: Pick<NodeGateway, 'sendCommand' | 'isConnected' | 'supports' | 'on' | 'off'>;
  leases: Pick<LeaseService, 'findActiveByOwner'>;
  /** Authenticates viewers: header, cookie or a stream token (browsers cannot set WebSocket headers). */
  resolver: PrincipalResolver;
  /** Team pools (ADR-0038): a device hidden from the viewer is unknown, checked again on re-check. */
  visibility?: Pick<TeamVisibility, 'deviceHidden'>;
  /**
   * XENON_ALLOWED_ORIGINS. A viewer signed in by cookie must come from the Hub's own origin or one
   * of these; key-authenticated viewers are not checked.
   */
  allowedOrigins?: readonly string[];
  /** XENON_TRUST_PROXY: the own-origin check may use X-Forwarded-Host. */
  trustProxy?: boolean;
  maxSize?: number;
  /** How long a stream stays open after its last viewer leaves. */
  idleCloseMs?: number;
  /** How long the Node has to open its media channel after stream.open. */
  openTimeoutMs?: number;
  /**
   * How often a viewer's credential is resolved again (a revoked key or ended sign-in closes the
   * viewer) and how long its lease check is trusted before it is re-read.
   */
  leaseCheckTtlMs?: number;
  /** Where remote-control take and release are audited (never each input). */
  audit?: AuditSink;
  /** Stream health (STR-012); a fresh one by default. Tests pass one with their own clock. */
  health?: StreamHealth;
}

interface Viewer {
  ws: WebSocket;
  /** Who opened this viewer; replaced by every re-check. */
  principal: Principal;
  /** What the viewer authenticated with, to resolve it again. Never logged. */
  credential: Credential | null;
  /** Re-resolves the credential and the lease every `leaseCheckTtlMs`. */
  recheckTimer: NodeJS.Timeout | null;
  /** Session id whose lease allows input; null for a read-only viewer. */
  session: string | null;
  /**
   * `?session=` as asked for. A viewer opened with a stream token is view-only and ignores it
   * until it authenticates with a key over the socket (`{type: 'auth'}`).
   */
  requestedSession: string | null;
  checkedAt: number;
  /** The last credential and lease check, shared by inputs that arrive while it is still running. */
  check: Promise<string | null>;
  /** True while `check` is still running; the periodic re-check skips a tick meanwhile. */
  checking: boolean;
  /** Inputs are handled one at a time so they reach the device in the order sent. */
  queue: Promise<void>;
  warnedReadOnly: boolean;
  /** Sent the stream's meta and cached frames; only then does it get live frames. */
  primed: boolean;
  /** The viewer's address at upgrade, for the audit trail. */
  ip: string | null;
  /** Audited control state: none yet, holding control, or refused (recorded once). */
  control: 'none' | 'held' | 'refused';
}

interface Stream {
  id: string;
  deviceId: string;
  udid: string;
  nodeId: string;
  media: WebSocket | null;
  meta: nodeProtocol.MediaMeta | null;
  gop: Buffer[];
  /** When this stream last asked its Node for a keyframe (ms), so requests stay rare. */
  keyframeAskedAt: number;
  /**
   * The cache dropped a group that outgrew it and holds no keyframe until the next one. Only
   * then is one asked for: between a config and its keyframe (milliseconds) one is coming anyway.
   */
  gopOverflowed: boolean;
  viewers: Set<Viewer>;
  idleTimer: NodeJS.Timeout | null;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
}

/**
 * Live device screens through the Hub. A Node opens one outbound media channel per stream and
 * the Hub fans its H.264 frames out to any number of browser viewers, so viewers never need to
 * reach the Node. Input from a viewer is forwarded only while that viewer's session holds the
 * device's lease, and carries the lease's fencing token for the Node to check again.
 */
export class StreamRelay {
  private readonly db: any;
  private readonly gateway: StreamRelayOptions['gateway'];
  private readonly leases: StreamRelayOptions['leases'];
  private readonly resolver: PrincipalResolver;
  private readonly visibility?: Pick<TeamVisibility, 'deviceHidden'>;
  private readonly allowedOrigins: readonly string[];
  private readonly trustProxy: boolean;
  private readonly maxSize: number;
  private readonly idleCloseMs: number;
  private readonly openTimeoutMs: number;
  private readonly leaseCheckTtlMs: number;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  /** By device id: one stream per device, shared by all its viewers. */
  private readonly streams = new Map<string, Stream>();
  /** What the relay saw of its streams (STR-012), read by Lab health and the metrics. */
  readonly health: StreamHealth;
  private readonly listeners: Array<[http.Server, (...args: any[]) => void]> = [];
  /** True once the media channel is served on the mutual-TLS Node listener (ADR-0016). */
  private mtls = false;

  /**
   * `media` is how this listener treats Node media channels; `viewers` whether it serves the
   * browser's stream WebSocket (never on the Node listener).
   */
  private upgradeHandler(media: NodeChannelMode, viewers: boolean) {
    return (req: http.IncomingMessage, socket: any, head: Buffer) =>
      this.onUpgrade(req, socket, head, media, viewers);
  }

  private onUpgrade(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    media: NodeChannelMode,
    viewers: boolean,
  ): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://hub');
    } catch {
      // No upgrade handler can serve a URL that does not parse; never let it throw here.
      return this.refuse(socket, 400, 'Bad request');
    }
    const decode = (s: string): string | null => {
      try {
        return decodeURIComponent(s);
      } catch {
        return null;
      }
    };
    if (url.pathname.startsWith(nodeProtocol.NODE_MEDIA_WS_PREFIX)) {
      claimUpgrade(req);
      const streamId = decode(url.pathname.slice(nodeProtocol.NODE_MEDIA_WS_PREFIX.length));
      if (streamId === null) return this.refuse(socket, 400, 'Bad request');
      const admitted = admitNodeChannel(req, socket, media);
      if (!admitted) return;
      void this.acceptMedia(req, socket, head, streamId, admitted.certificateSha256);
      return;
    }
    if (!viewers) return;
    const viewer = VIEWER_PATH.exec(url.pathname);
    if (viewer) {
      claimUpgrade(req);
      const udid = decode(viewer[1]);
      if (udid === null) return this.refuse(socket, 400, 'Bad request');
      void this.acceptViewer(req, socket, head, udid, url.searchParams);
    }
  }

  constructor(options: StreamRelayOptions) {
    this.db = options.db;
    this.gateway = options.gateway;
    this.leases = options.leases;
    this.resolver = options.resolver;
    this.visibility = options.visibility;
    this.allowedOrigins = options.allowedOrigins ?? [];
    this.trustProxy = options.trustProxy === true;
    this.maxSize = options.maxSize ?? 1280;
    this.idleCloseMs = options.idleCloseMs ?? 10_000;
    // iOS needs the longest: finding the capture device and the first frame take several seconds.
    this.openTimeoutMs = options.openTimeoutMs ?? 45_000;
    this.health = options.health ?? new StreamHealth();
    this.leaseCheckTtlMs = options.leaseCheckTtlMs ?? LEASE_CHECK_TTL_MS;
    this.audit = options.audit;
    this.gateway.on('node:up', this.onNodeUp);
    this.gateway.on('node:down', this.onNodeDown);
  }

  // A Node closes its streams when it loses its Hub, but over a cut network the media channel's
  // close never arrives, and its viewers would keep the last frame for a live one.
  //
  // A Node saying hello has already closed every stream of its connection before, whether or not
  // that one was seen to go.
  private readonly onNodeUp = ({ nodeId }: { nodeId: string }) => this.endNodeStreams(nodeId);
  // The gateway records a disconnect before telling of it: by then the Node may be back, with
  // new streams that are none of this.
  private readonly onNodeDown = ({ nodeId }: { nodeId: string }) => {
    if (!this.gateway.isConnected(nodeId)) this.endNodeStreams(nodeId);
  };

  private endNodeStreams(nodeId: string): void {
    for (const stream of [...this.streams.values()]) {
      if (stream.nodeId !== nodeId) continue;
      const reason = 'the Node disconnected';
      // Before its first picture, this is a start that failed, and health counts it as one.
      if (stream.meta) this.end(stream, reason, 'node_lost');
      else this.fail(stream, reason, 'node_refused');
    }
  }

  private readonly audit?: AuditSink;

  /** Records a change of the viewer's control state; inputs in between are not audited. */
  private auditControl(stream: Stream, viewer: Viewer, next: Viewer['control']): void {
    const before = viewer.control;
    if (before === next) return;
    viewer.control = next;
    const take = next !== 'none' && !(before === 'held' && next === 'refused');
    void this.audit?.record({
      orgId: viewer.principal.orgId,
      action: take ? 'control.take' : 'control.release',
      actor: actorOf(viewer.principal),
      ip: viewer.ip,
      target: { type: 'device', id: stream.udid },
      outcome: next === 'refused' && before === 'none' ? 'failure' : 'success',
      ...(next === 'refused' && before === 'none'
        ? { reason: 'no lease of this session on the device, or not its creator' }
        : {}),
      detail: { session: viewer.session },
    });
  }

  /**
   * Serve viewers and media channels on `server`; with `nodeServer` (the mutual-TLS Node listener,
   * ADR-0016) serve media channels there only, to Nodes with their pinned certificate.
   */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, this.upgradeHandler(nodeServer ? 'closed' : 'plain', true));
    if (nodeServer) this.listen(nodeServer, this.upgradeHandler('mtls', false));
  }

  private listen(server: http.Server, handler: (...args: any[]) => void): void {
    server.on('upgrade', handler);
    this.listeners.push([server, handler]);
  }

  async close(): Promise<void> {
    this.gateway.off('node:up', this.onNodeUp);
    this.gateway.off('node:down', this.onNodeDown);
    for (const [server, handler] of this.listeners.splice(0)) server.off('upgrade', handler);
    for (const stream of [...this.streams.values()]) {
      this.end(stream, 'hub shutting down', 'hub_shutdown');
    }
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  /** Open streams and the last hour of starts, failures and drops, for Lab health (STR-012). */
  healthSnapshot(): StreamHealthSnapshot {
    return this.health.snapshot();
  }

  /** Stream ids currently open, for diagnostics and tests. */
  openStreams(): { deviceId: string; udid: string; viewers: number; streaming: boolean }[] {
    return [...this.streams.values()].map((s) => ({
      deviceId: s.deviceId,
      udid: s.udid,
      viewers: s.viewers.size,
      streaming: s.media !== null,
    }));
  }

  private refuse(socket: any, status: number, message: string): void {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`,
    );
    socket.destroy();
  }

  // ── Viewers ────────────────────────────────────────────────────────────────

  private async acceptViewer(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    udid: string,
    params: URLSearchParams,
  ): Promise<void> {
    try {
      const credential = extractCredential(req);
      let principal: Principal | null;
      try {
        principal = await this.resolver.resolve(credential);
      } catch (err) {
        // The message only: a verifier error must never echo the credential back into logs.
        log.error(`Authentication unavailable for a viewer: ${(err as Error)?.message}`);
        return this.refuse(socket, 503, 'Authentication unavailable');
      }
      if (!principal) return this.refuse(socket, 401, 'Unauthorized');
      if (
        principal.via === 'cookie' &&
        !originAllowed(req, this.allowedOrigins, { trustProxy: this.trustProxy })
      ) {
        return this.refuse(socket, 403, 'Forbidden origin');
      }
      if (!can(principal, 'streams:view')) return this.refuse(socket, 403, 'Forbidden');
      // A token names one device by id (the same udid may be another device on another host).
      const tokenDevice = principal.via === 'stream_token' ? principal.stream?.deviceId : undefined;
      if (principal.via === 'stream_token' && !tokenDevice) {
        return this.refuse(socket, 401, 'Unauthorized');
      }

      const device = await this.db.device.findFirst({
        // Another organisation's device is unknown to this viewer.
        where: {
          udid,
          nodeId: { not: null },
          organizationId: principal.orgId,
          ...(tokenDevice ? { id: tokenDevice } : {}),
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (!device || (await this.visibility?.deviceHidden(principal, device.udid))) {
        return this.refuse(socket, 404, 'Unknown device');
      }
      if (!this.gateway.isConnected(device.nodeId)) {
        // A browser cannot read a refused upgrade's status, so a share link could not tell this
        // from a dead link. A token that got this far is good: accept it and say why.
        if (principal.via !== 'stream_token') return this.refuse(socket, 409, 'Node offline');
        return this.wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', () => undefined);
          ws.close(VIEWER_CLOSE_NODE_OFFLINE, 'Node offline');
        });
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const viewer: Viewer = {
          ws,
          principal,
          credential,
          recheckTimer: null,
          // A token is view only: its viewer never gets input from `?session=`.
          session: principal.via === 'stream_token' ? null : params.get('session') || null,
          requestedSession: params.get('session') || null,
          checkedAt: 0,
          check: Promise.resolve(null),
          checking: false,
          queue: Promise.resolve(),
          warnedReadOnly: false,
          primed: false,
          ip: upgradeIp(req, this.trustProxy),
          control: 'none',
        };
        void this.join(device, viewer);
      });
    } catch (err) {
      log.error(`Viewer for ${udid} failed: ${(err as Error).message}`);
      this.refuse(socket, 500, 'Internal error');
    }
  }

  private async join(device: { id: string; udid: string; nodeId: string }, viewer: Viewer) {
    const send = (message: object) =>
      viewer.ws.readyState === WebSocket.OPEN && viewer.ws.send(JSON.stringify(message));
    let stream = this.streams.get(device.id);
    const fresh = !stream;
    if (!stream) {
      stream = this.create(device);
      this.streams.set(device.id, stream);
    }
    stream.viewers.add(viewer);
    this.health.viewers(stream.id, stream.viewers.size);
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    stream.idleTimer = null;

    viewer.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = data.toString();
      // In order with inputs, so an input sent right after `auth` already counts as controlled.
      viewer.queue = viewer.queue
        .then(() => this.onViewerMessage(stream!, viewer, text))
        // The error's message only, never the text: an `auth` message carries a key.
        .catch((err) =>
          log.warn(`Input from a viewer of ${stream!.udid} failed: ${(err as Error)?.message}`),
        );
    });
    viewer.ws.on('close', () => this.leave(stream!, viewer));
    viewer.ws.on('error', () => this.leave(stream!, viewer));
    // Every viewer, read-only ones included, is re-checked so a revoked key loses the picture too.
    // A slow database must not pile re-checks up: a tick is skipped while one is still running.
    viewer.recheckTimer = setInterval(() => {
      if (viewer.checking) return;
      void this.recheck(stream!, viewer).catch(() => undefined);
    }, this.leaseCheckTtlMs);
    viewer.recheckTimer.unref();

    send({
      type: 'status',
      state: stream.media ? 'streaming' : 'starting',
      control: viewer.session !== null && can(viewer.principal, 'devices:control'),
    });
    if (fresh) void this.open(stream);
    try {
      await stream.ready;
    } catch {
      // fail() or end() has already told this viewer why and closed it.
      return;
    }
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    // Nothing is awaited from here on, so no frame can be broadcast in between.
    if (stream.meta) {
      send({
        type: 'meta',
        width: stream.meta.width,
        height: stream.meta.height,
        // jpeg: an iOS simulator's picture, one whole image per frame (docs/adr/0039).
        codec: stream.meta.codec ?? 'h264',
      });
    }
    for (const frame of stream.gop) viewer.ws.send(frame);
    viewer.primed = true;
    this.askForKeyframe(stream);
  }

  /**
   * A viewer handed the codec config and no keyframe (the group outgrew the cache) would wait
   * for the encoder's next one, up to ten seconds. Ask the Node for one now. Restarting the
   * encoder resets every viewer's decoder, so this is never done for a viewer that can already
   * decode, and at most once every few seconds per stream. Any viewer may cause it, a view-only
   * one too, but only once per overflow: the keyframe it brings is cached until the group
   * outgrows the cache again.
   */
  private askForKeyframe(stream: Stream): void {
    if ((stream.meta?.codec ?? 'h264') !== 'h264') return;
    if (!stream.gopOverflowed) return;
    if (!stream.media || stream.media.readyState !== WebSocket.OPEN) return;
    if (!this.gateway.supports(stream.nodeId, STREAM_KEYFRAME_CAPABILITY)) return;
    const now = Date.now();
    if (now - stream.keyframeAskedAt < KEYFRAME_REQUEST_INTERVAL_MS) return;
    stream.keyframeAskedAt = now;
    const request: nodeProtocol.MediaKeyframeRequest = { type: 'stream.keyframe' };
    stream.media.send(JSON.stringify(request));
  }

  private leave(stream: Stream, viewer: Viewer): void {
    if (viewer.recheckTimer) clearInterval(viewer.recheckTimer);
    viewer.recheckTimer = null;
    if (!stream.viewers.delete(viewer)) return;
    this.health.viewers(stream.id, stream.viewers.size);
    if (viewer.control === 'held') this.auditControl(stream, viewer, 'none');
    if (
      stream.viewers.size === 0 &&
      !stream.idleTimer &&
      this.streams.get(stream.deviceId) === stream
    ) {
      stream.idleTimer = setTimeout(
        () => this.end(stream, 'no viewers', 'no_viewers'),
        this.idleCloseMs,
      );
      stream.idleTimer.unref();
    }
  }

  private async onViewerMessage(stream: Stream, viewer: Viewer, raw: string): Promise<void> {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.type === 'auth') return this.onViewerAuth(stream, viewer, message.key);
    const event = toInputEvent(message);
    if (!event) return;

    const token = await this.controlToken(stream, viewer);
    // Only a viewer that asked for control (named a session) takes or loses it.
    if (viewer.session) this.auditControl(stream, viewer, token ? 'held' : 'refused');
    if (!token) {
      if (!viewer.warnedReadOnly && viewer.ws.readyState === WebSocket.OPEN) {
        viewer.warnedReadOnly = true;
        viewer.ws.send(
          JSON.stringify({
            type: 'error',
            message: 'Read-only: take control of the device to send input',
          }),
        );
      }
      return;
    }
    if (stream.media?.readyState !== WebSocket.OPEN) return;
    const input: nodeProtocol.MediaInput = { type: 'input', fencing_token: token, event };
    stream.media.send(JSON.stringify(input));
  }

  /**
   * `{type: 'auth', key}` on a viewer opened with an own stream token (ADR-0015): a dashboard
   * signed in with a key, which cannot put the key in the URL, upgrades its viewer to its key so it
   * can take control. The key must resolve to the token's organisation and actor; from then on the
   * viewer is re-checked with the key. A share-link viewer, or a key that does not resolve or is
   * someone else's, is closed (4401). The key is never logged.
   */
  private async onViewerAuth(stream: Stream, viewer: Viewer, key: unknown): Promise<void> {
    const before = viewer.principal;
    if (before.via !== 'stream_token') return; // already authenticated by a credential of its own
    if (before.stream?.use !== 'own' || typeof key !== 'string' || !key || key.length > 512) {
      this.dropViewer(viewer, VIEWER_CLOSE_UNAUTHORIZED, 'authentication refused');
      return;
    }
    // Judged from the address the viewer's socket opened from (ADR-0053).
    const credential: Credential = {
      kind: 'key',
      key,
      source: 'message',
      address: viewer.credential?.address,
    };
    let principal: Principal | null;
    try {
      principal = await this.resolver.resolve(credential);
    } catch (err) {
      log.warn(`Could not check a viewer's key: ${(err as Error)?.message}`);
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ type: 'error', message: 'Authentication unavailable' }));
      }
      return;
    }
    if (
      !principal ||
      principal.orgId !== before.orgId ||
      principal.actor.type !== before.actor.type ||
      principal.actor.id !== before.actor.id ||
      !can(principal, 'streams:view')
    ) {
      this.dropViewer(viewer, VIEWER_CLOSE_UNAUTHORIZED, 'authentication refused');
      return;
    }
    viewer.credential = credential;
    viewer.principal = principal;
    viewer.session = viewer.requestedSession;
    // The next input re-checks at once, with the key.
    viewer.checkedAt = 0;
    viewer.checking = false;
    viewer.warnedReadOnly = false;
    if (viewer.ws.readyState === WebSocket.OPEN) {
      viewer.ws.send(
        JSON.stringify({
          type: 'status',
          state: stream.media ? 'streaming' : 'starting',
          control: viewer.session !== null && can(principal, 'devices:control'),
        }),
      );
    }
  }

  /** The fencing token this viewer may send input with; null when it may not control. */
  private controlToken(stream: Stream, viewer: Viewer): Promise<string | null> {
    if (!viewer.session) return Promise.resolve(null);
    // Touch moves arrive many times a second; the check is re-run at most every leaseCheckTtlMs,
    // and never while one is still running.
    if (viewer.checking || Date.now() - viewer.checkedAt < this.leaseCheckTtlMs) {
      return viewer.check;
    }
    return this.recheck(stream, viewer);
  }

  /**
   * Resolve the viewer's credential again, then its right to control. Closes the viewer when the
   * credential no longer resolves (4401) or no longer allows watching (4403). A viewer that may
   * watch but not control, or whose credential cannot be checked right now, keeps its picture;
   * its token is null.
   */
  private recheck(stream: Stream, viewer: Viewer): Promise<string | null> {
    viewer.checkedAt = Date.now();
    viewer.checking = true;
    // An `auth` message may replace the credential while this check runs; its result is then stale.
    const credential = viewer.credential;
    const check = (async () => {
      let principal: Principal | null;
      try {
        // `admitted`: an own stream token opened this viewer in time; only what it stands on
        // still matters. A share link's expiry ends the viewer.
        principal = await this.resolver.resolve(credential, { admitted: true });
      } catch (err) {
        // A transient failure (the database is down, say) keeps the picture but not control,
        // until a later re-check succeeds. Only a credential that no longer resolves closes it.
        log.warn(`Could not re-check a viewer's credential: ${(err as Error)?.message}`);
        return null;
      }
      if (viewer.credential !== credential) return null;
      if (!principal) {
        this.dropViewer(viewer, VIEWER_CLOSE_UNAUTHORIZED, 'credential no longer valid');
        return null;
      }
      // The device was found in the first principal's organisation; it must stay the same.
      if (
        principal.orgId !== viewer.principal.orgId ||
        principal.actor.id !== viewer.principal.actor.id ||
        !can(principal, 'streams:view') ||
        (await this.visibility?.deviceHidden(principal, stream.udid))
      ) {
        this.dropViewer(viewer, VIEWER_CLOSE_FORBIDDEN, 'no longer allowed to view');
        return null;
      }
      viewer.principal = principal;
      const token = await this.controlTokenFor(stream, viewer, principal).catch(() => null);
      if (token) viewer.warnedReadOnly = false;
      return token;
    })().finally(() => {
      if (viewer.check === check) viewer.checking = false;
    });
    viewer.check = check;
    return check;
  }

  /**
   * Control needs `devices:control`, the session's lease on this device in the viewer's
   * organisation and, unless the role may act on others' sessions (`auth/sessionOwnership.ts`:
   * org admins, platform admins, the bootstrap principal), being the one who created it.
   */
  private async controlTokenFor(
    stream: Stream,
    viewer: Viewer,
    principal: Principal,
  ): Promise<string | null> {
    const session = viewer.session;
    // A stream token never controls, whatever its scopes say (ADR-0015).
    if (principal.via === 'stream_token') return null;
    if (!session || !can(principal, 'devices:control')) return null;
    const held = await this.leases.findActiveByOwner(principal.orgId, {
      type: 'session',
      id: session,
    });
    if (!held || held.device.id !== stream.deviceId) return null;
    if (!actsOnOthersSessions(principal)) {
      const request = await this.db.sessionRequest.findFirst({
        where: { id: session, organizationId: principal.orgId },
        select: { createdByType: true, createdById: true },
      });
      if (!mayActOnSession(principal, request)) return null;
    }
    return held.lease.fencingToken.toString();
  }

  /**
   * Closes every viewer opened by this user (code 4401, reason `revoked`), except those that
   * authenticated with `exceptSessionId` (or a stream token minted by it). With `cookieOnly`,
   * viewers authenticated by an API key, or a stream token minted with one, stay: a key keeps
   * working after a password change. Returns how many were closed.
   */
  closeForActor(
    actorId: string,
    opts: { exceptSessionId?: string; cookieOnly?: boolean } = {},
  ): number {
    let closed = 0;
    for (const stream of this.streams.values()) {
      for (const viewer of [...stream.viewers]) {
        const p = viewer.principal;
        if (p.actor.type !== 'user' || p.actor.id !== actorId) continue;
        const keyBased = p.via === 'key' || (p.via === 'stream_token' && !!p.keyId);
        if (opts.cookieOnly && keyBased) continue;
        if (opts.exceptSessionId && p.sessionId === opts.exceptSessionId) continue;
        this.dropViewer(viewer, VIEWER_CLOSE_UNAUTHORIZED, 'revoked');
        closed++;
      }
    }
    return closed;
  }

  private dropViewer(viewer: Viewer, code: number, reason: string): void {
    if (viewer.recheckTimer) clearInterval(viewer.recheckTimer);
    viewer.recheckTimer = null;
    if (viewer.ws.readyState === WebSocket.OPEN) {
      viewer.ws.send(JSON.stringify({ type: 'ended', reason }));
      viewer.ws.close(code, reason);
    }
  }

  // ── Streams ────────────────────────────────────────────────────────────────

  private create(device: { id: string; udid: string; nodeId: string }): Stream {
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => undefined); // observed by each viewer
    return {
      id: randomUUID(),
      deviceId: device.id,
      udid: device.udid,
      nodeId: device.nodeId,
      media: null,
      meta: null,
      gop: [],
      keyframeAskedAt: 0,
      gopOverflowed: false,
      viewers: new Set(),
      idleTimer: null,
      ready,
      resolveReady,
      rejectReady,
    };
  }

  private async open(stream: Stream): Promise<void> {
    this.health.requested(stream.id, stream.deviceId, stream.udid);
    // join() counted the first viewer before the stream was known here.
    this.health.viewers(stream.id, stream.viewers.size);
    const asked = Date.now();
    // Runs until the first frame metadata arrives, not just until the Node answers: a Node can
    // accept stream.open and still never open its media channel.
    const timer = setTimeout(
      () =>
        this.fail(
          stream,
          `Node did not start the stream within ${this.openTimeoutMs} ms`,
          'open_timeout',
        ),
      this.openTimeoutMs,
    );
    stream.ready.then(
      () => {
        clearTimeout(timer);
        recordStreamStart('started', Date.now() - asked);
      },
      () => clearTimeout(timer),
    );
    try {
      await this.gateway.sendCommand(stream.nodeId, {
        commandType: 'stream.open',
        deviceUdid: stream.udid,
        fencingToken: 0n,
        timeoutMs: this.openTimeoutMs,
        params: { stream_id: stream.id, max_size: this.maxSize },
      });
    } catch (err) {
      this.fail(
        stream,
        `Node could not start the stream: ${(err as Error).message}`,
        'node_refused',
      );
    }
  }

  private fail(stream: Stream, reason: string, cause: StartFailure): void {
    log.warn(`Stream for ${stream.udid}: ${reason}`);
    // Once per stream: a timeout after a refusal finds the stream already gone.
    if (this.streams.get(stream.deviceId) === stream) {
      this.health.startFailed(stream.id, cause);
      recordStreamStart(cause);
    }
    for (const viewer of stream.viewers) {
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ type: 'error', message: reason }));
      }
    }
    stream.rejectReady(new Error(reason));
    this.end(stream, reason, 'start_failed');
  }

  /**
   * Stop a stream: tell the Node, close its media channel and every viewer. `cause` is the
   * relay's own name for why, never the Node's message (it is a metric label).
   */
  private end(stream: Stream, reason: string, cause: EndCause): void {
    if (this.streams.get(stream.deviceId) !== stream) return;
    this.streams.delete(stream.deviceId);
    // Counted here, after the guard: fail() and the media channel's close both come through.
    const dropped =
      (cause === 'device_stream_stopped' || cause === 'node_lost') &&
      stream.meta !== null &&
      stream.viewers.size > 0;
    this.health.ended(stream.id, cause, stream.viewers.size);
    if (dropped) recordStreamDropped();
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    stream.rejectReady(new Error(reason));
    void this.gateway
      .sendCommand(stream.nodeId, {
        commandType: 'stream.close',
        deviceUdid: stream.udid,
        fencingToken: 0n,
        timeoutMs: 5_000,
        params: { stream_id: stream.id },
      })
      .catch(() => undefined);
    // A lost Node's channel may never answer a close.
    if (cause === 'node_lost') stream.media?.terminate();
    else stream.media?.close(1000, 'stream closed');
    for (const viewer of stream.viewers) {
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ type: 'ended', reason }));
        viewer.ws.close(1000, 'stream ended');
      }
    }
    log.info(`Stream for ${stream.udid} closed (${reason})`);
  }

  // ── Media channel from the Node ────────────────────────────────────────────

  private async acceptMedia(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    streamId: string,
    certificateSha256: string | null,
  ) {
    try {
      const nodeId = req.headers['x-xenon-node-id'];
      const credential = req.headers['x-xenon-node-credential'];
      if (typeof nodeId !== 'string' || typeof credential !== 'string') {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      const node = await this.db.node.findUnique({ where: { id: nodeId } });
      if (!node?.credentialHash || !safeEqual(hashCredential(credential), node.credentialHash)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      // The certificate pinned for the Node this channel claims to be, not just any Node's.
      if (!certificateMatchesPin(node, certificateSha256, this.mtls)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      const stream = [...this.streams.values()].find((s) => s.id === streamId);
      // A Node may only feed a stream the Hub asked it for, on one of its own devices.
      if (!stream || stream.nodeId !== nodeId) return this.refuse(socket, 404, 'Unknown stream');
      if (stream.media) return this.refuse(socket, 409, 'Stream already connected');

      this.wss.handleUpgrade(req, socket, head, (ws) => this.onMedia(stream, ws));
    } catch (err) {
      log.error(`Media channel ${streamId} failed: ${(err as Error).message}`);
      this.refuse(socket, 500, 'Internal error');
    }
  }

  private onMedia(stream: Stream, ws: WebSocket): void {
    stream.media = ws;
    ws.on('message', (data, isBinary) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (!isBinary) {
        try {
          const meta = JSON.parse(buffer.toString());
          if (meta?.type === 'stream.meta' && meta.width > 0 && meta.height > 0) {
            stream.meta = meta;
            this.health.firstPicture(stream.id);
            stream.resolveReady();
            this.broadcast(
              stream,
              JSON.stringify({
                type: 'meta',
                width: meta.width,
                height: meta.height,
                codec: meta.codec ?? 'h264',
              }),
            );
          }
        } catch {
          /* ignore malformed text */
        }
        return;
      }
      if (buffer.length < nodeProtocol.MEDIA_HEADER_BYTES) return;
      const flags = buffer[0];
      // A config packet is codec setup, not a picture.
      if (!(flags & nodeProtocol.MEDIA_FLAG_CONFIG)) this.health.frame(stream.id, buffer.length);
      const hadKeyframe = gopHasKeyframe(stream.gop);
      stream.gop = cacheFrame(stream.gop, buffer);
      if (flags & (nodeProtocol.MEDIA_FLAG_CONFIG | nodeProtocol.MEDIA_FLAG_KEYFRAME)) {
        stream.gopOverflowed = false;
      } else if (hadKeyframe && !gopHasKeyframe(stream.gop)) stream.gopOverflowed = true;
      this.broadcast(stream, buffer);
    });
    ws.on('close', () => {
      if (stream.media === ws) stream.media = null;
      this.end(stream, 'device stream stopped', 'device_stream_stopped');
    });
    ws.on('error', (err) => log.warn(`Media channel for ${stream.udid}: ${err.message}`));
    log.info(`Stream for ${stream.udid} connected`);
  }

  private broadcast(stream: Stream, data: Buffer | string): void {
    for (const viewer of stream.viewers) {
      if (!viewer.primed || viewer.ws.readyState !== WebSocket.OPEN) continue;
      if (viewer.ws.bufferedAmount > MAX_VIEWER_BUFFER_BYTES) {
        log.warn(`Viewer of ${stream.udid} too slow; disconnecting it`);
        this.health.slowViewer(stream.id);
        recordSlowViewer();
        viewer.ws.close(1013, 'viewer too slow');
        continue;
      }
      viewer.ws.send(data);
    }
  }
}

/** Translate a browser message into a protocol input event; null for anything else. */
export function toInputEvent(message: any): nodeProtocol.InputEvent | null {
  if (message?.t === 'touch') {
    const action = ({ 0: 'down', 1: 'up', 2: 'move' } as Record<number, 'down' | 'up' | 'move'>)[
      message.a
    ];
    const x = Number(message.x);
    const y = Number(message.y);
    if (!action || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { kind: 'touch', action, x, y };
  }
  if (message?.t === 'key' && Number.isInteger(message.code) && message.code >= 0) {
    return { kind: 'key', keycode: message.code };
  }
  if (message?.t === 'text' && typeof message.s === 'string' && message.s.length > 0) {
    return { kind: 'text', text: message.s.slice(0, 300) };
  }
  // Too long is refused, not cut: half a pasted token is worse than none. Never logged.
  // The first bound is on UTF-16 units, so a huge string is never expanded just to count it.
  if (message?.t === 'paste' && typeof message.s === 'string' && message.s.length <= 10000) {
    const length = [...message.s].length;
    return length > 0 && length <= 5000 ? { kind: 'paste', text: message.s } : null;
  }
  if (message?.t === 'scroll') {
    const [x, y, dx, dy] = [message.x, message.y, message.dx, message.dy].map(Number);
    if (![x, y, dx, dy].every(Number.isFinite) || (dx === 0 && dy === 0)) return null;
    const bound = (v: number) => Math.max(-16, Math.min(16, v));
    return { kind: 'scroll', x, y, dx: bound(dx), dy: bound(dy) };
  }
  return null;
}
