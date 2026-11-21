import { WebSocket } from 'ws';
import { nodeProtocol } from '@xenon/core';

/**
 * A scriptable Node speaking protocol v1, for developing and testing the Hub without a real
 * agent. It applies the two rules every Node must: reject a command whose fencing token is
 * older than the newest seen for that device, and run a repeated command_id only once.
 */

export type CommandBehaviour = 'ok' | 'reject' | 'error' | 'ack-only' | 'silent';

export interface FakeNodeIdentity {
  name: string;
  enrollmentToken?: string;
  nodeId?: string;
  credential?: string;
}

export class HubRefused extends Error {
  constructor(readonly payload: nodeProtocol.HubErrorPayload) {
    super(`${payload.code}: ${payload.message}`);
  }
}

export class FakeNode {
  nodeId: string | null = null;
  credential: string | null = null;
  welcome: nodeProtocol.HubWelcomePayload | null = null;
  behaviour: CommandBehaviour = 'ok';
  readonly commands: nodeProtocol.CommandPayload[] = [];
  /** Commands the Node actually ran (accepted and not a duplicate). */
  readonly executed: nodeProtocol.CommandPayload[] = [];
  readonly newestToken = new Map<string, bigint>();

  private ws: WebSocket | null = null;
  private seq = 0;
  private readonly results = new Map<string, nodeProtocol.CommandResultPayload>();
  private closed: Promise<void> = Promise.resolve();

  constructor(private readonly url: string) {}

  /** Connect and say hello. Resolves on hub.welcome, rejects with HubRefused on hub.error. */
  connect(identity: FakeNodeIdentity): Promise<nodeProtocol.HubWelcomePayload> {
    this.seq = 0;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    this.closed = new Promise((resolve) => ws.once('close', () => resolve()));
    return new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () =>
        this.send('node.hello', {
          name: identity.name,
          agent_version: '0.0.0-fake',
          host_platform: 'macos',
          ...(identity.enrollmentToken ? { enrollment_token: identity.enrollmentToken } : {}),
          ...(identity.nodeId ? { node_id: identity.nodeId } : {}),
          ...(identity.credential ? { credential: identity.credential } : {}),
        }),
      );
      ws.on('message', (data) => {
        const message = nodeProtocol.parseHubMessage(data.toString());
        if (message.type === 'hub.welcome') {
          this.welcome = message.payload;
          this.nodeId = message.payload.node_id;
          this.credential = message.payload.credential ?? identity.credential ?? null;
          resolve(message.payload);
        } else if (message.type === 'hub.error') {
          reject(new HubRefused(message.payload));
        } else {
          this.onCommand(message.payload);
        }
      });
    });
  }

  /** Reconnect with the credential issued at enrollment. */
  reconnect(name: string): Promise<nodeProtocol.HubWelcomePayload> {
    return this.connect({ name, nodeId: this.nodeId!, credential: this.credential! });
  }

  send(type: string, payload: object, seq = this.seq++): void {
    this.ws?.send(JSON.stringify({ protocol_version: 1, seq, type, payload }));
  }

  sendRaw(text: string): void {
    this.ws?.send(text);
  }

  inventory(devices: Partial<nodeProtocol.ReportedDevice>[]): void {
    this.send('node.inventory', {
      devices: devices.map((d) => ({ platform: 'android', os_version: '14', ready: true, ...d })),
    });
  }

  heartbeat(): void {
    this.send('node.heartbeat', {});
  }

  /** Close cleanly and wait until the socket is gone. */
  async disconnect(): Promise<void> {
    this.ws?.close();
    await this.closed;
  }

  /** Drop the connection without a close handshake, as a crash or network cut would. */
  async crash(): Promise<void> {
    this.ws?.terminate();
    await this.closed;
  }

  whenClosed(): Promise<void> {
    return this.closed;
  }

  private onCommand(command: nodeProtocol.CommandPayload): void {
    this.commands.push(command);
    if (this.behaviour === 'silent') return;

    const previous = this.results.get(command.command_id);
    if (previous) {
      this.send('command.ack', { command_id: command.command_id, accepted: true });
      this.send('command.result', previous);
      return;
    }

    const token = BigInt(command.fencing_token);
    const newest = this.newestToken.get(command.device_udid) ?? -1n;
    let refusal: string | null = null;
    if (token < newest) refusal = 'stale_fencing_token';
    else if (Date.parse(command.deadline) < Date.now()) refusal = 'deadline_passed';
    else if (this.behaviour === 'reject') refusal = 'refused_by_test';
    if (refusal) {
      this.send('command.ack', {
        command_id: command.command_id,
        accepted: false,
        reason: refusal,
      });
      return;
    }

    this.newestToken.set(command.device_udid, token);
    this.send('command.ack', { command_id: command.command_id, accepted: true });
    if (this.behaviour === 'ack-only') return;

    this.executed.push(command);
    const result: nodeProtocol.CommandResultPayload =
      this.behaviour === 'error'
        ? {
            command_id: command.command_id,
            status: 'error',
            error: { code: 'device_unreachable', message: 'simulated failure' },
          }
        : {
            command_id: command.command_id,
            status: 'ok',
            result: { echoed: command.command_type },
          };
    this.results.set(command.command_id, result);
    this.send('command.result', result);
  }
}
