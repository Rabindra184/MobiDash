/**
 * Hub <-> Node protocol v1 (docs/adr/0003-node-protocol-v1.md).
 *
 * The JSON Schema in proto/node-v1 is the source of truth; the types in v1.generated.ts are
 * generated from it. This module validates raw messages against that schema.
 */
import Ajv, { type ValidateFunction } from 'ajv';
import { NODE_PROTOCOL_V1_SCHEMA } from './v1.generated';
import type {
  AppReinstallRequest,
  ArtifactUploadComplete,
  AutomationStartResult,
  ArtifactUploadRequest,
  Command,
  CommandAck,
  CommandResult,
  HubAppReinstall,
  HubArtifact,
  HubError,
  HubWelcome,
  NodeHeartbeat,
  NodeHello,
  NodeInventory,
  NodeProtocolV1Message,
  SessionCrash,
  SessionMetrics,
} from './v1.generated';

export * from './v1.generated';

export const NODE_PROTOCOL_VERSION = 1;
export const NODE_WS_PATH = '/ws/nodes';
/** Media channel a Node opens per stream; see MediaMeta in the schema. */
export const NODE_MEDIA_WS_PREFIX = '/ws/nodes/media/';

/** Tunnel channel a Node opens per automation session; see TunnelRequest in the schema. */
export const NODE_TUNNEL_WS_PREFIX = '/ws/nodes/tunnel/';

/**
 * Network channel a Node opens per automation session that uses a private-network tunnel
 * (ADR-0025): binary relay frames, see `network/frames.ts` in the Hub.
 */
export const NODE_NET_WS_PREFIX = '/ws/nodes/net/';

/** Log channel a Node opens per live device log (ADR-0029); text frames, see LogBatch. */
export const NODE_LOGS_WS_PREFIX = '/ws/nodes/logs/';

/** Flags byte at the start of every binary media frame. */
export const MEDIA_FLAG_CONFIG = 0x01;
export const MEDIA_FLAG_KEYFRAME = 0x02;
/** flags (1) + presentation time (8). */
export const MEDIA_HEADER_BYTES = 9;

export type NodeToHubMessage =
  | NodeHello
  | NodeInventory
  | NodeHeartbeat
  | CommandAck
  | CommandResult
  | ArtifactUploadRequest
  | ArtifactUploadComplete
  | AppReinstallRequest
  | SessionMetrics
  | SessionCrash;
export type HubToNodeMessage = HubWelcome | HubError | Command | HubArtifact | HubAppReinstall;

export class ProtocolError extends Error {
  constructor(
    readonly code: 'invalid_message' | 'unsupported_version',
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

const DEFINITION_BY_TYPE: Record<NodeProtocolV1Message['type'], string> = {
  'node.hello': 'NodeHello',
  'node.inventory': 'NodeInventory',
  'node.heartbeat': 'NodeHeartbeat',
  'command.ack': 'CommandAck',
  'command.result': 'CommandResult',
  'hub.welcome': 'HubWelcome',
  'hub.error': 'HubError',
  command: 'Command',
  'artifact.upload_request': 'ArtifactUploadRequest',
  'artifact.upload_complete': 'ArtifactUploadComplete',
  'hub.artifact': 'HubArtifact',
  'app.reinstall_request': 'AppReinstallRequest',
  'hub.app_reinstall': 'HubAppReinstall',
  'session.metrics': 'SessionMetrics',
  'session.crash': 'SessionCrash',
};

const NODE_TYPES = new Set([
  'node.hello',
  'node.inventory',
  'node.heartbeat',
  'command.ack',
  'command.result',
  'artifact.upload_request',
  'artifact.upload_complete',
  'app.reinstall_request',
  'session.metrics',
  'session.crash',
]);

const ajv = new Ajv({ strict: false, allErrors: false });
ajv.addSchema(NODE_PROTOCOL_V1_SCHEMA as unknown as object, 'node-v1');
const validators = new Map<string, ValidateFunction>();

function validatorFor(type: string): ValidateFunction | undefined {
  const definition = (DEFINITION_BY_TYPE as Record<string, string | undefined>)[type];
  if (!definition) return undefined;
  let validate = validators.get(type);
  if (!validate) {
    validate = ajv.getSchema(`node-v1#/definitions/${definition}`);
    if (validate) validators.set(type, validate);
  }
  return validate;
}

/** Parse and validate any protocol message. Throws ProtocolError. */
export function parseProtocolMessage(raw: string | unknown): NodeProtocolV1Message {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ProtocolError('invalid_message', 'message is not valid JSON');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolError('invalid_message', 'message must be a JSON object');
  }
  const message = value as { protocol_version?: unknown; type?: unknown };
  if (
    typeof message.protocol_version === 'number' &&
    message.protocol_version !== NODE_PROTOCOL_VERSION
  ) {
    throw new ProtocolError(
      'unsupported_version',
      `protocol version ${message.protocol_version} is not supported (expected ${NODE_PROTOCOL_VERSION})`,
    );
  }
  const validate = typeof message.type === 'string' ? validatorFor(message.type) : undefined;
  if (!validate) {
    throw new ProtocolError(
      'invalid_message',
      `unknown message type ${JSON.stringify(message.type)}`,
    );
  }
  if (!validate(value)) {
    const first = validate.errors?.[0];
    throw new ProtocolError(
      'invalid_message',
      `invalid ${message.type}: ${first?.instancePath ?? ''} ${first?.message ?? 'schema violation'}`.trim(),
    );
  }
  return value as NodeProtocolV1Message;
}

/** Parse a message the Hub received. Rejects message types only the Hub may send. */
export function parseNodeMessage(raw: string | unknown): NodeToHubMessage {
  const message = parseProtocolMessage(raw);
  if (!NODE_TYPES.has(message.type)) {
    throw new ProtocolError('invalid_message', `${message.type} cannot be sent by a Node`);
  }
  return message as NodeToHubMessage;
}

/** Parse a message a Node received. Rejects message types only a Node may send. */
export function parseHubMessage(raw: string | unknown): HubToNodeMessage {
  const message = parseProtocolMessage(raw);
  if (NODE_TYPES.has(message.type)) {
    throw new ProtocolError('invalid_message', `${message.type} cannot be sent by the Hub`);
  }
  return message as HubToNodeMessage;
}

/**
 * The result of a successful automation.start, checked against its schema definition; null when
 * it is not one (CommandResult.result is a free object on the wire).
 */
export function parseAutomationStartResult(result: unknown): AutomationStartResult | null {
  const validate = ajv.getSchema('node-v1#/definitions/AutomationStartResult');
  return validate && validate(result) ? (result as AutomationStartResult) : null;
}
