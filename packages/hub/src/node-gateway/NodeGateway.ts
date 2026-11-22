import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon/core';
import { DeviceRegistry } from './DeviceRegistry';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { randomToken, safeEqual, sha256Hex } from '../auth/secrets';

const log = createLogger('NodeGateway');

/**
 * Hub side of Node protocol v1 (docs/adr/0003-node-protocol-v1.md): a plain WebSocket at
 * /ws/nodes. Authenticates Nodes, persists their inventory, detects dead Nodes and delivers
 * acknowledged commands.
 */

export interface NodeGatewayOptions {
  /** Prisma client. */
  db: any;
  /** Bootstrap secret a new Node presents once to obtain its own credential. */
  enrollmentToken: string | null;
  heartbeatIntervalMs?: number;
  deadAfterMs?: number;
  /** How long a Node may take to acknowledge a command. */
  ackTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** Answers artifact upload requests (docs/adr/0012); without it Nodes get storage_unavailable. */
  artifacts?: ArtifactUploads;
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

/** Artifact requests one Node connection may have in flight; more are refused with `busy`. */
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
  private readonly enrollmentToken: string | null;
  private readonly heartbeatIntervalMs: number;
  private readonly deadAfterMs: number;
  private readonly ackTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly artifacts: ArtifactUploads | null;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly connections = new Map<string, Connection>();
  /** Every open socket, registered or not, so shutdown can wait for each to finish. */
  private readonly sockets = new Set<Connection>();
  private readonly pending = new Map<string, PendingCommand>();
  private livenessTimer: NodeJS.Timeout | null = null;
  private server: http.Server | null = null;
  private readonly onUpgrade = (req: http.IncomingMessage, socket: any, head: Buffer) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== nodeProtocol.NODE_WS_PATH) return; // leave Socket.io's upgrades alone
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  };

  constructor(options: NodeGatewayOptions) {
    super();
    this.db = options.db;
    this.enrollmentToken = options.enrollmentToken;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
    this.deadAfterMs = options.deadAfterMs ?? 15_000;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 3_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
    this.artifacts = options.artifacts ?? null;
    this.registry = new DeviceRegistry(options.db);
  }

  attach(server: http.Server): void {
    this.server = server;
    server.on('upgrade', this.onUpgrade);
    this.livenessTimer = setInterval(
      () => this.dropSilentNodes(),
      Math.max(50, Math.floor(this.deadAfterMs / 3)),
    );
    this.livenessTimer.unref();
  }

  async close(): Promise<void> {
    if (this.livenessTimer) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
    this.server?.off('upgrade', this.onUpgrade);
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

  isConnected(nodeId: string): boolean {
    return this.connections.has(nodeId);
  }

  connectedNodeIds(): string[] {
    return [...this.connections.keys()];
  }

  /** Whether the connected Node runs this command type. False when it is not connected. */
  supports(nodeId: string, commandType: nodeProtocol.CommandPayload['command_type']): boolean {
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

  private accept(ws: WebSocket): void {
    const connection: Connection = {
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
      case 'node.heartbeat':
        await this.db.node.updateMany({
          where: { id: connection.nodeId },
          data: { lastHeartbeatAt: new Date() },
        });
        break;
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

  private async onHello(
    connection: Connection,
    hello: nodeProtocol.NodeHelloPayload,
  ): Promise<void> {
    const supportedCommands = hello.supported_commands ?? [];
    const facts = {
      supportedCommands,
      agentVersion: hello.agent_version,
      hostPlatform: hello.host_platform,
      protocolVersion: nodeProtocol.NODE_PROTOCOL_VERSION,
      status: 'ONLINE',
      lastHeartbeatAt: new Date(),
    };
    let node: { id: string; name: string };
    let issuedCredential: string | undefined;

    if (hello.enrollment_token !== undefined) {
      if (!this.enrollmentToken || !safeEqual(hello.enrollment_token, this.enrollmentToken)) {
        this.refuse(connection, 'unauthorized', 'enrollment token rejected');
        return;
      }
      // Enrolling an existing name replaces its credential: the old holder is locked out.
      issuedCredential = randomToken();
      const credentialHash = hashCredential(issuedCredential);
      node = await this.db.node.upsert({
        where: { name: hello.name },
        // Nodes enrolled with the global token join the default organisation. Only a direct
        // database update moves a Node to another one (per-organisation enrollment: XEN-066).
        create: { name: hello.name, credentialHash, organizationId: DEFAULT_ORG_ID, ...facts },
        update: { credentialHash, ...facts },
      });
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
      node = await this.db.node.update({ where: { id: found.id }, data: facts });
    }

    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    const previous = this.connections.get(node.id);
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
    // updateMany: a Node row removed meanwhile must not turn a disconnect into an error.
    await this.db.node.updateMany({ where: { id: nodeId }, data: { status: 'OFFLINE' } });
    const devices = await this.registry.markNodeDisconnected(nodeId);
    log.warn(`Node ${connection.name} (${nodeId}) disconnected; ${devices} device(s) unreachable`);
    this.emit('node:down', { nodeId, name: connection.name, devices });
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
