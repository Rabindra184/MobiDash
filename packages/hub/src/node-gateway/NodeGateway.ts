import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon-device-management/core';
import { DeviceRegistry } from './DeviceRegistry';
import { NodeEnrollmentService, nodeActor } from './NodeEnrollment';
import { NODE_STALE_MS, sanitizeDevice, sanitizeHost } from './health';
import { admitNodeChannel, type NodeChannelMode } from './NodeTls';
import type { AuditSink } from '../audit/AuditService';
import { upgradeIp } from '../audit/context';
import { randomToken, safeEqual, sha256Hex } from '../auth/secrets';
import { claimUpgrade } from '../http/upgradeClaim';

const log = createLogger('NodeGateway');
/** Timestamps are stored as UTC `timestamp(3)`, like Prisma writes them. */
const NOW = `(now() AT TIME ZONE 'utc')`;

/**
 * Hub side of Node protocol v1 (docs/adr/0003-node-protocol-v1.md): a plain WebSocket at
 * /ws/nodes. Authenticates Nodes, persists their inventory, detects dead Nodes and delivers
 * acknowledged commands.
 */

export interface NodeGatewayOptions {
  /** Prisma client. */
  db: any;
  /**
   * XENON_NODE_TOKEN: the optional, reusable shared enrollment secret; Nodes enrolled with it
   * join the default organisation. Organisation tokens (ADR-0016) work with or without it.
   */
  enrollmentToken: string | null;
  audit?: AuditSink;
  /** Believe X-Forwarded-For on the plain listener (never on the Node TLS listener). */
  trustProxy?: boolean;
  heartbeatIntervalMs?: number;
  deadAfterMs?: number;
  /** How long a Node may take to acknowledge a command. */
  ackTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** A Node not connected here that no Hub heard from this long is offline (default 2 minutes). */
  silentNodeAfterMs?: number;
  /** How often that is checked (default 30 s). */
  silentNodeSweepMs?: number;
  /** Answers artifact upload requests (docs/adr/0012); without it Nodes get storage_unavailable. */
  artifacts?: ArtifactUploads;
  /** Answers app.reinstall_request during cleanup (docs/adr/0013); without it Nodes get `none`. */
  reinstalls?: CleanupReinstalls;
  /** Keeps session.metrics batches (docs/adr/0035); without it they are dropped. */
  metrics?: SessionMetricsIngest;
  /** Keeps session.crash reports (docs/adr/0058); without it they are dropped. */
  crashes?: SessionCrashIngest;
}

/** What the gateway needs from SessionCrashService. */
export interface SessionCrashIngest {
  record(nodeId: string, crash: nodeProtocol.SessionCrashPayload): Promise<boolean>;
}

/** What the gateway needs from SessionMetricsService. */
export interface SessionMetricsIngest {
  ingest(nodeId: string, batch: nodeProtocol.SessionMetricsPayload): Promise<string>;
}

/** Listed in `supported_commands` by a Node that samples sessions' CPU and memory (ADR-0035). */
export const SESSION_METRICS_CAPABILITY = 'session.metrics';
/**
 * Listed by a Node that applies `automation.start`'s `network_profile` before Appium starts
 * (docs/adr/0049).
 */
export const NETWORK_AT_START_CAPABILITY = 'automation.network_profile';
/** `device.network` takes `loss_ppm`: UDP loss on the agent's VPN (docs/adr/0049). */
export const NETWORK_LOSS_CAPABILITY = 'network.loss';
/** A media channel's `stream.keyframe` restarts the stream's encoder (MediaKeyframeRequest). */
export const STREAM_KEYFRAME_CAPABILITY = 'stream.keyframe';
/** `automation.start` takes `app`: the Node fetches a library app and answers its path (ADR-0060). */
export const AUTOMATION_APP_CAPABILITY = 'automation.app';
/** Batches one Node connection may have being stored; more are dropped, never queued. */
const MAX_METRIC_BATCHES_IN_FLIGHT = 8;
/**
 * Crash reports one Node connection may have waiting to be stored, one at a time. An iPhone's
 * arrive together at a session's end and are never sent again, and one Node may end several
 * sessions at once, so the bound is well above the 50 a session may have (each is under 9 KiB);
 * more are dropped.
 */
const MAX_CRASHES_QUEUED = 512;

/** What the gateway needs from CleanupReinstallService. */
export interface CleanupReinstalls {
  offer(
    nodeId: string,
    request: nodeProtocol.AppReinstallRequestPayload,
  ): Promise<nodeProtocol.HubAppReinstallPayload>;
}

/** What the gateway needs from ArtifactService. */
export interface ArtifactUploads {
  requestUpload(
    nodeId: string,
    request: nodeProtocol.ArtifactUploadRequestPayload,
  ): Promise<nodeProtocol.HubArtifactPayload>;
  completeUpload(
    nodeId: string,
    done: nodeProtocol.ArtifactUploadCompletePayload,
  ): Promise<nodeProtocol.HubArtifactPayload>;
}

/** Listed in `supported_commands` by a Node that serves private-network tunnels (ADR-0025). */
export const NETWORK_TUNNEL_CAPABILITY = 'network.tunnel';

/**
 * Artifact and reinstall requests one Node connection may have in flight; more are refused with
 * `busy`.
 */
const MAX_ARTIFACT_REQUESTS_IN_FLIGHT = 16;

export type CommandErrorCode =
  | 'node_offline'
  | 'not_acknowledged'
  | 'rejected'
  | 'failed'
  | 'timeout'
  | 'node_disconnected';

/** What a Node that lists no `supported_commands` in its hello can run. */
export const ORIGINAL_COMMANDS: readonly nodeProtocol.CommandPayload['command_type'][] = [
  'lease.grant',
  'lease.end',
  'stream.open',
  'stream.close',
  'automation.start',
  'automation.stop',
];

export class CommandError extends Error {
  /**
   * True when the Node may have run the command anyway. Callers must not blindly retry such a
   * command under a new command_id; they fence it out with a newer lease instead.
   */
  readonly outcomeUnknown: boolean;

  constructor(
    readonly code: CommandErrorCode,
    message: string,
    /** The Node's own error code from command.result (`failed` only), e.g. `install_failed`. */
    readonly nodeCode?: string,
  ) {
    super(message);
    this.name = 'CommandError';
    this.outcomeUnknown =
      code === 'not_acknowledged' || code === 'timeout' || code === 'node_disconnected';
  }
}

export interface SendCommandRequest {
  commandType: nodeProtocol.CommandPayload['command_type'];
  deviceUdid: string;
  fencingToken: bigint;
  params?: Record<string, unknown>;
  /** Time allowed for the whole command; also sent to the Node as its deadline. */
  timeoutMs?: number;
  /** Supply to re-send the same logical command; the Node de-duplicates on it. */
  commandId?: string;
}

interface Connection {
  ws: WebSocket;
  nodeId: string | null;
  name: string | null;
  outSeq: number;
  lastInSeq: number;
  lastSeen: number;
  queue: Promise<void>;
  helloTimer: NodeJS.Timeout | null;
  /** Command types the Node said it runs; a Node that does not know one would ignore it. */
  supported: Set<string>;
  artifactRequests: number;
  metricBatches: number;
  /** Crash reports waiting on `crashQueue`, stored in arrival order off the message queue. */
  crashesQueued: number;
  crashQueue: Promise<void>;
  /** SHA-256 of the client certificate presented on this connection; null without mutual TLS. */
  certificateSha256: string | null;
  ip: string | null;
  /**
   * The `last_heartbeat_at` this Hub last wrote for the Node (hello, then each heartbeat). Any
   * other value in the row means another Hub has heard from it since: the Node moved there.
   */
  beatWritten: Date | null;
}

interface PendingCommand {
  nodeId: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: CommandError) => void;
  ackTimer: NodeJS.Timeout;
  deadlineTimer: NodeJS.Timeout;
}

/** How a Node credential is stored. Shared with the media channel, which authenticates Nodes too. */
export const hashCredential = sha256Hex;

export class NodeGateway extends EventEmitter {
  readonly registry: DeviceRegistry;
  private readonly db: any;
  private readonly enrollment: NodeEnrollmentService;
  private readonly audit: AuditSink | undefined;
  private readonly trustProxy: boolean;
  /** True once a Node TLS listener is attached: every Node must present a certificate. */
  private mtls = false;
  private readonly heartbeatIntervalMs: number;
  private readonly deadAfterMs: number;
  private readonly ackTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly silentNodeAfterMs: number;
  private readonly silentNodeSweepMs: number;
  private readonly artifacts: ArtifactUploads | null;
  private readonly reinstalls: CleanupReinstalls | null;
  private readonly metrics: SessionMetricsIngest | null;
  private readonly crashes: SessionCrashIngest | null;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly connections = new Map<string, Connection>();
  /** Every open socket, registered or not, so shutdown can wait for each to finish. */
  private readonly sockets = new Set<Connection>();
  private readonly pending = new Map<string, PendingCommand>();
  private livenessTimer: NodeJS.Timeout | null = null;
  private silentNodeTimer: NodeJS.Timeout | null = null;
  private silentSweep: Promise<void> | null = null;
  private readonly upgradeListeners: Array<[http.Server, (...args: any[]) => void]> = [];

  private upgradeHandler(mode: NodeChannelMode) {
    return (req: http.IncomingMessage, socket: any, head: Buffer) => {
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== nodeProtocol.NODE_WS_PATH) return; // leave other channels' upgrades alone
      claimUpgrade(req);
      const admitted = admitNodeChannel(req, socket, mode);
      if (!admitted) return;
      const ip = upgradeIp(req, mode === 'plain' && this.trustProxy);
      this.wss.handleUpgrade(req, socket, head, (ws) =>
        this.accept(ws, admitted.certificateSha256, ip),
      );
    };
  }

  constructor(options: NodeGatewayOptions) {
    super();
    this.db = options.db;
    this.audit = options.audit;
    this.trustProxy = options.trustProxy === true;
    this.enrollment = new NodeEnrollmentService(options.db, {
      legacyToken: options.enrollmentToken,
      audit: options.audit,
    });
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.deadAfterMs = options.deadAfterMs ?? 15_000;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 3_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
    this.silentNodeAfterMs = options.silentNodeAfterMs ?? NODE_STALE_MS;
    this.silentNodeSweepMs = options.silentNodeSweepMs ?? 30_000;
    this.artifacts = options.artifacts ?? null;
    this.reinstalls = options.reinstalls ?? null;
    this.metrics = options.metrics ?? null;
    this.crashes = options.crashes ?? null;
    this.registry = new DeviceRegistry(options.db);
  }

  /**
   * Serve /ws/nodes on `server`; with `nodeServer` (the mutual-TLS Node listener, ADR-0016) serve
   * it there only, to Nodes with a certificate, and refuse it on `server`.
   */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, nodeServer ? 'closed' : 'plain');
    if (nodeServer) this.listen(nodeServer, 'mtls');
    this.livenessTimer = setInterval(
      () => this.dropSilentNodes(),
      Math.max(50, Math.floor(this.deadAfterMs / 3)),
    );
    this.livenessTimer.unref();
    // Once now, for the Nodes this process held before it died, and then for Nodes whose Hub died.
    this.sweepSilentNodes();
    this.silentNodeTimer = setInterval(() => this.sweepSilentNodes(), this.silentNodeSweepMs);
    this.silentNodeTimer.unref();
  }

  /**
   * Disconnect the devices of Nodes no Hub has heard from for NODE_STALE_MS (the lab's offline
   * rule, docs/adr/0033). The Nodes connected here are this gateway's own business (dropSilentNodes).
   * Resolves when the sweep is done; never rejects.
   */
  sweepSilentNodes(): Promise<void> {
    if (this.silentSweep) return this.silentSweep;
    const cutoff = new Date(Date.now() - this.silentNodeAfterMs);
    this.silentSweep = this.registry
      .disconnectSilentNodes(cutoff, [...this.connections.keys()])
      .then((swept) => {
        for (const { nodeId, name, devices } of swept) {
          log.warn(
            `Node ${name} (${nodeId}) silent since before ${cutoff.toISOString()}; ${devices} device(s) unreachable`,
          );
          this.emit('node:down', { nodeId, name, devices });
        }
      })
      .catch((err: unknown) => log.warn(`Silent Node sweep failed: ${(err as Error).message}`))
      .finally(() => {
        this.silentSweep = null;
      });
    return this.silentSweep;
  }

  private listen(server: http.Server, mode: NodeChannelMode): void {
    const handler = this.upgradeHandler(mode);
    server.on('upgrade', handler);
    this.upgradeListeners.push([server, handler]);
  }

  async close(): Promise<void> {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
    if (this.silentNodeTimer) clearInterval(this.silentNodeTimer);
    this.silentNodeTimer = null;
    await this.silentSweep;
    for (const [server, handler] of this.upgradeListeners.splice(0)) server.off('upgrade', handler);
    const open = [...this.sockets];
    await Promise.all(
      open.map(
        (connection) =>
          new Promise<void>((resolve) => {
            if (connection.ws.readyState === WebSocket.CLOSED) return resolve();
            connection.ws.once('close', () => resolve());
            connection.ws.terminate();
          }),
      ),
    );
    // Let each connection finish recording its disconnect before the caller tears down.
    await Promise.all(open.map((connection) => connection.queue));
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  /** Drop a Node's control connection at once: its close handling runs as for any other. */
  disconnect(nodeId: string): void {
    this.connections.get(nodeId)?.ws.terminate();
  }

  isConnected(nodeId: string): boolean {
    return this.connections.has(nodeId);
  }

  connectedNodeIds(): string[] {
    return [...this.connections.keys()];
  }

  /**
   * Whether the connected Node runs this command type, or has this capability (a name in
   * `supported_commands` that is not a command, such as `session.recording`). False when it is
   * not connected.
   */
  supports(
    nodeId: string,
    commandType:
      | nodeProtocol.CommandPayload['command_type']
      | 'session.recording'
      | typeof NETWORK_TUNNEL_CAPABILITY
      | typeof SESSION_METRICS_CAPABILITY
      | typeof NETWORK_AT_START_CAPABILITY
      | typeof NETWORK_LOSS_CAPABILITY
      | typeof STREAM_KEYFRAME_CAPABILITY
      | typeof AUTOMATION_APP_CAPABILITY,
  ): boolean {
    return this.connections.get(nodeId)?.supported.has(commandType) ?? false;
  }

  /**
   * Deliver a command and wait for its result. Rejects with CommandError; check
   * `outcomeUnknown` before deciding what to do next.
   */
  sendCommand(nodeId: string, request: SendCommandRequest): Promise<Record<string, unknown>> {
    const connection = this.connections.get(nodeId);
    if (!connection) {
      return Promise.reject(new CommandError('node_offline', `Node ${nodeId} is not connected`));
    }
    if (!connection.supported.has(request.commandType)) {
      // Never sent: a Node that does not know the type would leave it unanswered.
      return Promise.reject(
        new CommandError('rejected', `Node ${nodeId} does not support ${request.commandType}`),
      );
    }
    const commandId = request.commandId ?? randomUUID();
    const timeoutMs = request.timeoutMs ?? 10_000;

    return new Promise((resolve, reject) => {
      const fail = (code: CommandErrorCode, message: string) => {
        this.settle(commandId);
        reject(new CommandError(code, message));
      };
      this.pending.set(commandId, {
        nodeId,
        resolve: (result) => {
          this.settle(commandId);
          resolve(result);
        },
        reject: (error) => {
          this.settle(commandId);
          reject(error);
        },
        ackTimer: setTimeout(
          () => fail('not_acknowledged', `Node did not acknowledge ${request.commandType}`),
          Math.min(this.ackTimeoutMs, timeoutMs),
        ),
        deadlineTimer: setTimeout(
          () => fail('timeout', `${request.commandType} did not finish in ${timeoutMs} ms`),
          timeoutMs,
        ),
      });
      this.send(connection, 'command', {
        command_id: commandId,
        command_type: request.commandType,
        device_udid: request.deviceUdid,
        fencing_token: request.fencingToken.toString(),
        deadline: new Date(Date.now() + timeoutMs).toISOString(),
        params: request.params ?? {},
      });
    });
  }

  private settle(commandId: string): void {
    const pending = this.pending.get(commandId);
    if (!pending) return;
    clearTimeout(pending.ackTimer);
    clearTimeout(pending.deadlineTimer);
    this.pending.delete(commandId);
  }

  private accept(ws: WebSocket, certificateSha256: string | null, ip: string | null): void {
    const connection: Connection = {
      certificateSha256,
      ip,
      ws,
      nodeId: null,
      name: null,
      outSeq: 0,
      lastInSeq: -1,
      lastSeen: Date.now(),
      queue: Promise.resolve(),
      helloTimer: null,
      supported: new Set(ORIGINAL_COMMANDS),
      artifactRequests: 0,
      metricBatches: 0,
      crashesQueued: 0,
      crashQueue: Promise.resolve(),
      beatWritten: null,
    };
    this.sockets.add(connection);
    connection.helloTimer = setTimeout(
      () => this.refuse(connection, 'hello_required', 'no node.hello received'),
      this.helloTimeoutMs,
    );

    ws.on('message', (data) => {
      // One message at a time per connection, so inventory never overtakes hello.
      connection.queue = connection.queue
        .then(() => this.onMessage(connection, data.toString()))
        .catch((err) => log.error(`Node message handling failed: ${err?.stack ?? err}`));
    });
    ws.on('close', () => {
      connection.queue = connection.queue
        .then(() => this.onClose(connection))
        .catch((err) => log.error(`Node close handling failed: ${err?.stack ?? err}`))
        // Forgotten only once its disconnect is fully recorded; close() waits on this.
        .finally(() => this.sockets.delete(connection));
    });
    ws.on('error', (err) => log.warn(`Node socket error: ${err.message}`));
  }

  private send(connection: Connection, type: string, payload: object): void {
    if (connection.ws.readyState !== WebSocket.OPEN) return;
    connection.ws.send(
      JSON.stringify({
        protocol_version: nodeProtocol.NODE_PROTOCOL_VERSION,
        seq: connection.outSeq++,
        type,
        payload,
      }),
    );
  }

  private refuse(
    connection: Connection,
    code: nodeProtocol.HubErrorPayload['code'],
    message: string,
  ): void {
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    this.send(connection, 'hub.error', { code, message });
    connection.ws.close(1008, code);
  }

  private async onMessage(connection: Connection, raw: string): Promise<void> {
    let message: nodeProtocol.NodeToHubMessage;
    try {
      message = nodeProtocol.parseNodeMessage(raw);
    } catch (err) {
      const code = err instanceof nodeProtocol.ProtocolError ? err.code : 'invalid_message';
      this.refuse(connection, code, (err as Error).message);
      return;
    }
    connection.lastSeen = Date.now();
    // A replayed or duplicated frame is dropped, not processed twice.
    if (message.seq <= connection.lastInSeq) return;
    connection.lastInSeq = message.seq;

    if (!connection.nodeId) {
      if (message.type !== 'node.hello') {
        this.refuse(connection, 'hello_required', `${message.type} before node.hello`);
        return;
      }
      await this.onHello(connection, message.payload);
      return;
    }

    switch (message.type) {
      case 'node.hello':
        break; // already registered on this connection
      case 'node.heartbeat': {
        const beatAt = new Date();
        const beat = await this.db.node.updateMany({
          where: { id: connection.nodeId, status: 'ONLINE' },
          data: { lastHeartbeatAt: beatAt },
        });
        if (beat.count > 0) connection.beatWritten = beatAt;
        if (beat.count === 0) {
          // Another Hub swept this Node as silent (sweepSilentNodes) while it was connected here,
          // so its devices are DISCONNECTED. Drop it: it reconnects, says hello and reports its
          // inventory, which sets them back.
          log.warn(`Node ${connection.name} (${connection.nodeId}) marked offline; dropping`);
          connection.ws.terminate();
          return;
        }
        if (message.payload.health) {
          await this.recordHealth(connection.nodeId, message.payload.health);
          this.emit('health', { nodeId: connection.nodeId });
        }
        break;
      }
      case 'node.inventory': {
        const node = { id: connection.nodeId, name: connection.name! };
        const summary = await this.registry.reconcile(node, message.payload.devices);
        this.emit('inventory', { nodeId: node.id, ...summary });
        break;
      }
      case 'command.ack': {
        const pending = this.pending.get(message.payload.command_id);
        if (!pending || pending.nodeId !== connection.nodeId) break;
        if (message.payload.accepted) clearTimeout(pending.ackTimer);
        else {
          pending.reject(
            new CommandError('rejected', message.payload.reason ?? 'rejected by Node'),
          );
        }
        break;
      }
      case 'command.result': {
        const pending = this.pending.get(message.payload.command_id);
        if (!pending || pending.nodeId !== connection.nodeId) break;
        if (message.payload.status === 'ok') pending.resolve(message.payload.result ?? {});
        else {
          const error = message.payload.error;
          pending.reject(
            new CommandError(
              'failed',
              error ? `${error.code}: ${error.message}` : 'failed',
              error?.code,
            ),
          );
        }
        break;
      }
      case 'artifact.upload_request':
      case 'artifact.upload_complete':
        this.onArtifactMessage(connection, connection.nodeId, message);
        break;
      case 'app.reinstall_request':
        this.onReinstallRequest(connection, connection.nodeId, message.payload);
        break;
      case 'session.metrics':
        this.onMetrics(connection, connection.nodeId, message.payload);
        break;
      case 'session.crash':
        this.onCrash(connection, connection.nodeId, message.payload);
        break;
    }
  }

  /**
   * Answered off the connection's message queue: a storage round trip must not hold up the Node's
   * heartbeats and command results. Bounded per connection.
   */
  private onArtifactMessage(
    connection: Connection,
    nodeId: string,
    message: nodeProtocol.ArtifactUploadRequest | nodeProtocol.ArtifactUploadComplete,
  ): void {
    const requestId = message.payload.request_id;
    const refuse = (code: string, text: string) =>
      this.send(connection, 'hub.artifact', {
        request_id: requestId,
        status: 'error',
        error: { code, message: text },
      });
    if (!this.artifacts) return refuse('storage_unavailable', 'the Hub stores no artifacts');
    if (connection.artifactRequests >= MAX_ARTIFACT_REQUESTS_IN_FLIGHT) {
      return refuse('busy', 'too many artifact requests in flight; retry later');
    }
    connection.artifactRequests++;
    const work =
      message.type === 'artifact.upload_request'
        ? this.artifacts.requestUpload(nodeId, message.payload)
        : this.artifacts.completeUpload(nodeId, message.payload);
    work
      .then((answer) => this.send(connection, 'hub.artifact', answer))
      .catch((err) => {
        log.error(`artifact ${message.type} from ${nodeId} failed: ${err?.message ?? err}`);
        refuse('internal', 'the Hub could not handle the request');
      })
      .finally(() => connection.artifactRequests--);
  }

  /** Stored off the message queue; nothing is answered, and a busy connection's batch is dropped. */
  private onMetrics(
    connection: Connection,
    nodeId: string,
    batch: nodeProtocol.SessionMetricsPayload,
  ): void {
    if (!this.metrics || connection.metricBatches >= MAX_METRIC_BATCHES_IN_FLIGHT) return;
    connection.metricBatches++;
    this.metrics
      .ingest(nodeId, batch)
      .then((outcome) => {
        if (outcome !== 'stored' && outcome !== 'empty') {
          log.debug(`session.metrics from ${nodeId} not kept: ${outcome}`);
        }
      })
      .catch((err) => log.error(`session.metrics from ${nodeId} failed: ${err?.message ?? err}`))
      .finally(() => connection.metricBatches--);
  }

  /**
   * Stored off the message queue, one at a time per connection; nothing is answered. Only the
   * outcome is logged: a crash's process and summary are the app's own text (docs/adr/0058).
   */
  private onCrash(
    connection: Connection,
    nodeId: string,
    crash: nodeProtocol.SessionCrashPayload,
  ): void {
    if (!this.crashes) return;
    if (connection.crashesQueued >= MAX_CRASHES_QUEUED) {
      log.debug(`session.crash from ${nodeId} dropped: too many queued`);
      return;
    }
    const crashes = this.crashes;
    connection.crashesQueued++;
    connection.crashQueue = connection.crashQueue
      .then(() => crashes.record(nodeId, crash))
      .then((kept) => {
        if (!kept) log.debug(`session.crash from ${nodeId} not kept`);
      })
      // Never the error's message: a database error may quote what was being stored.
      .catch((err) =>
        log.error(`session.crash from ${nodeId} failed: ${err?.code ?? err?.name ?? 'error'}`),
      )
      .finally(() => connection.crashesQueued--);
  }

  /** Off the message queue and bounded, like artifact requests: it signs a download. */
  private onReinstallRequest(
    connection: Connection,
    nodeId: string,
    request: nodeProtocol.AppReinstallRequestPayload,
  ): void {
    const answer = (payload: nodeProtocol.HubAppReinstallPayload) =>
      this.send(connection, 'hub.app_reinstall', payload);
    const refuse = (code: string, text: string) =>
      answer({ request_id: request.request_id, status: 'error', error: { code, message: text } });
    if (!this.reinstalls) {
      return answer({
        request_id: request.request_id,
        status: 'none',
        reason: 'this Hub has no app library',
      });
    }
    if (connection.artifactRequests >= MAX_ARTIFACT_REQUESTS_IN_FLIGHT) {
      return refuse('busy', 'too many requests in flight; retry later');
    }
    connection.artifactRequests++;
    this.reinstalls
      .offer(nodeId, request)
      .then(answer)
      .catch((err) => {
        log.error(`app.reinstall_request from ${nodeId} failed: ${err?.message ?? err}`);
        refuse('internal', 'the Hub could not handle the request');
      })
      .finally(() => connection.artifactRequests--);
  }

  /**
   * Keep a Node's newest health sample (docs/adr/0023): its host on its row, each device's on the
   * device this Node reports under that udid. Raw SQL so `updatedAt`, which orders cleanup claims,
   * is not touched by a sample, and so the history trigger (state columns only) never fires.
   */
  private async recordHealth(nodeId: string, health: nodeProtocol.NodeHealth): Promise<void> {
    const host = sanitizeHost(health.host);
    const devices = (health.devices ?? []).map((d) => ({
      udid: d.udid,
      health: sanitizeDevice(d, health.sampled_at),
    }));
    await this.db.$executeRawUnsafe(
      `UPDATE nodes SET host_health = $2::jsonb, health_reported_at = ${NOW} WHERE id = $1`,
      nodeId,
      JSON.stringify(host),
    );
    if (devices.length === 0) return;
    await this.db.$executeRawUnsafe(
      `UPDATE "Device" d SET health = s.health, health_reported_at = ${NOW}
         FROM jsonb_to_recordset($2::jsonb) AS s(udid text, health jsonb)
        WHERE d.node_id = $1 AND d.udid = s.udid`,
      nodeId,
      JSON.stringify(devices),
    );
  }

  private async onHello(
    connection: Connection,
    hello: nodeProtocol.NodeHelloPayload,
  ): Promise<void> {
    const supportedCommands = hello.supported_commands ?? [];
    // Only a certificate is kept: a team adds it to a debug build (docs/adr/0034).
    const ca = hello.capture_ca_pem;
    const captureCaPem =
      typeof ca === 'string' &&
      ca.length <= 8192 &&
      /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(ca)
        ? ca
        : null;
    const facts = {
      supportedCommands,
      captureCaPem,
      agentVersion: hello.agent_version,
      hostPlatform: hello.host_platform,
      protocolVersion: nodeProtocol.NODE_PROTOCOL_VERSION,
      status: 'ONLINE',
      lastHeartbeatAt: new Date(),
    };
    let node: { id: string; name: string };
    let issuedCredential: string | undefined;

    if (hello.enrollment_token !== undefined) {
      // Enrolling an existing name replaces its credential: the old holder is locked out.
      issuedCredential = randomToken();
      const enrolled = await this.enrollment.enroll({
        token: hello.enrollment_token,
        name: hello.name,
        certificateSha256: connection.certificateSha256,
        facts,
        credentialHash: hashCredential(issuedCredential),
        ip: connection.ip,
      });
      if (!enrolled.ok) {
        this.refuse(connection, 'unauthorized', enrolled.reason);
        return;
      }
      node = enrolled.node;
    } else {
      const found =
        hello.node_id && hello.credential
          ? await this.db.node.findUnique({ where: { id: hello.node_id } })
          : null;
      if (
        !found?.credentialHash ||
        !safeEqual(hashCredential(hello.credential!), found.credentialHash)
      ) {
        this.refuse(connection, 'unauthorized', 'unknown node or bad credential');
        return;
      }
      const presented = connection.certificateSha256;
      if (found.certificateSha256) {
        // A pinned Node presents exactly its certificate, on any listener.
        if (!presented || !safeEqual(presented, found.certificateSha256)) {
          await this.audit?.record({
            orgId: found.organizationId,
            action: 'node.certificate_mismatch',
            outcome: 'failure',
            actor: nodeActor(found.id),
            ip: connection.ip,
            target: { type: 'node', id: found.id },
            reason: presented ? 'a different client certificate' : 'no client certificate',
            detail: { name: found.name },
          });
          this.refuse(connection, 'unauthorized', 'client certificate does not match this Node');
          return;
        }
      }
      // A Node enrolled before mutual TLS pins the certificate it first connects with, on the
      // strength of its credential (trust on first use, ADR-0016).
      const pin = !found.certificateSha256 && presented !== null;
      // Only while the credential is still the one checked: a revocation may have just removed it.
      const kept = await this.db.node.updateMany({
        where: { id: found.id, credentialHash: found.credentialHash },
        data: {
          ...facts,
          ...(pin ? { certificateSha256: presented, certificatePinnedAt: new Date() } : {}),
        },
      });
      if (kept.count === 0) {
        this.refuse(connection, 'unauthorized', 'unknown node or bad credential');
        return;
      }
      node = found;
      if (pin) {
        await this.audit?.record({
          orgId: found.organizationId,
          action: 'node.certificate_pin',
          actor: nodeActor(found.id),
          ip: connection.ip,
          target: { type: 'node', id: found.id },
          detail: { name: found.name, certificateSha256: presented },
        });
      }
    }

    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    // A new connection starts without a host sample: a Node now running without sampling (or an
    // older agent) is not judged on what it said before, nor a returning one on an old reading.
    await this.db.$executeRawUnsafe(
      `UPDATE nodes SET host_health = NULL, health_reported_at = NULL WHERE id = $1`,
      node.id,
    );
    const previous = this.connections.get(node.id);
    connection.beatWritten = facts.lastHeartbeatAt;
    connection.nodeId = node.id;
    connection.name = node.name;
    if (hello.supported_commands) connection.supported = new Set(supportedCommands);
    this.connections.set(node.id, connection);
    // A reconnect replaces the old socket; its close must not mark the Node down.
    if (previous && previous !== connection) {
      previous.ws.terminate();
      // Sent on the old socket, never answered on this one: fail them now, not at their
      // deadline (a cleanup would otherwise time out and quarantine a healthy device).
      for (const [commandId, pending] of [...this.pending]) {
        if (pending.nodeId !== node.id) continue;
        pending.reject(
          new CommandError('node_disconnected', `Node reconnected during ${commandId}`),
        );
      }
    }

    this.send(connection, 'hub.welcome', {
      node_id: node.id,
      ...(issuedCredential ? { credential: issuedCredential } : {}),
      heartbeat_interval_ms: this.heartbeatIntervalMs,
      dead_after_ms: this.deadAfterMs,
    });
    log.info(`Node ${node.name} (${node.id}) connected`);
    this.emit('node:up', { nodeId: node.id, name: node.name });
  }

  private async onClose(connection: Connection): Promise<void> {
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    const nodeId = connection.nodeId;
    if (!nodeId || this.connections.get(nodeId) !== connection) return;
    this.connections.delete(nodeId);

    for (const [commandId, pending] of [...this.pending]) {
      if (pending.nodeId !== nodeId) continue;
      pending.reject(new CommandError('node_disconnected', `Node went away during ${commandId}`));
    }
    // Only while no other Hub has heard from the Node since this one last did: a close noticed
    // late, after the Node already said hello to another Hub, must not mark it (and its devices)
    // down there. Not marked here, the silent-Node sweep still catches one that really left.
    let devices: number | null = null;
    try {
      devices = await this.registry.markNodeClosed(nodeId, connection.beatWritten);
      if (devices === null) {
        log.info(`Node ${connection.name} (${nodeId}) left this Hub; another Hub has it now`);
      } else {
        log.warn(
          `Node ${connection.name} (${nodeId}) disconnected; ${devices} device(s) unreachable`,
        );
      }
    } finally {
      // The connection is gone whether or not that could be written; live screens must hear it.
      this.emit('node:down', { nodeId, name: connection.name, devices: devices ?? 0 });
    }
  }

  private dropSilentNodes(): void {
    const cutoff = Date.now() - this.deadAfterMs;
    for (const connection of this.connections.values()) {
      if (connection.lastSeen < cutoff) {
        log.warn(`Node ${connection.name} silent for ${this.deadAfterMs} ms; dropping`);
        connection.ws.terminate();
      }
    }
  }
}
