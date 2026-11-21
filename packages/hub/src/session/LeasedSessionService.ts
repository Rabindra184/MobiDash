import { randomUUID } from 'crypto';
import { createLogger } from '@xenon/core';
import type { LeaseService, LeasedDevice } from '../lease/LeaseService';
import { LeaseNotHeldError } from '../lease/LeaseService';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';

const log = createLogger('LeasedSessionService');

/**
 * Session allocation on the v1 path: a Postgres lease decides ownership, then the owning Node
 * is told about it over the Node gateway. Runs beside the Socket.io SessionRouter until the
 * Rust Node replaces the TypeScript one.
 */

export interface AllocatedSession {
  status: 'ALLOCATED';
  sessionId: string;
  leaseId: string;
  /** Decimal string: a 64-bit value that must not pass through a JSON number. */
  fencingToken: string;
  expiresAt: string;
  device: { id: string; udid: string; nodeId: string; platform: string | null; sdk: string | null };
}

export type CreateSessionOutcome =
  | AllocatedSession
  | { status: 'QUEUED'; sessionId: string }
  | { status: 'FAILED'; sessionId: string; reason: string };

export interface LeasedSessionOptions {
  leases: LeaseService;
  gateway: Pick<NodeGateway, 'sendCommand'>;
  defaultTtlMs?: number;
  commandTimeoutMs?: number;
}

export class LeasedSessionService {
  private readonly leases: LeaseService;
  private readonly gateway: Pick<NodeGateway, 'sendCommand'>;
  private readonly defaultTtlMs: number;
  private readonly commandTimeoutMs: number;

  constructor(options: LeasedSessionOptions) {
    this.leases = options.leases;
    this.gateway = options.gateway;
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60_000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000;
  }

  async create(
    capabilities: Record<string, unknown>,
    options: { ttlMs?: number } = {},
  ): Promise<CreateSessionOutcome> {
    const sessionId = randomUUID();
    const tags = capabilities['xenon:tags'];
    const acquired = await this.leases.acquire({
      owner: { type: 'session', id: sessionId },
      ttlMs: options.ttlMs ?? this.defaultTtlMs,
      platform: asString(capabilities['platformName']),
      versionPrefix: asString(capabilities['appium:platformVersion']),
      udid: asString(capabilities['appium:udid']),
      tags: Array.isArray(tags) ? tags.map(String) : undefined,
    });
    if (!acquired) {
      log.info(`Session ${sessionId}: no device available`);
      return { status: 'QUEUED', sessionId };
    }

    const { lease, device } = acquired;
    try {
      if (!device.nodeId) throw new CommandError('node_offline', 'device has no owning Node');
      await this.gateway.sendCommand(device.nodeId, {
        commandType: 'lease.grant',
        deviceUdid: device.udid,
        fencingToken: lease.fencingToken,
        timeoutMs: this.commandTimeoutMs,
        params: {
          lease_id: lease.id,
          owner_type: lease.ownerType,
          owner_id: lease.ownerId,
          expires_at: lease.expiresAt.toISOString(),
          capabilities,
        },
      });
    } catch (err) {
      // Releasing is safe even when the Node may have applied the grant: the next lease on
      // this device carries a larger fencing token, which makes the Node drop this one.
      const reason = err instanceof CommandError ? err.code : 'internal_error';
      await this.leases.release(lease.id, lease.fencingToken, `grant_failed:${reason}`);
      log.warn(`Session ${sessionId}: Node did not accept the lease (${(err as Error).message})`);
      return { status: 'FAILED', sessionId, reason };
    }

    log.info(`Session ${sessionId} allocated device ${device.udid} (token ${lease.fencingToken})`);
    return {
      status: 'ALLOCATED',
      sessionId,
      leaseId: lease.id,
      fencingToken: lease.fencingToken.toString(),
      expiresAt: lease.expiresAt.toISOString(),
      device: toDevice(device),
    };
  }

  /** Extend the session's lease. Returns the new expiry, or null when it is no longer held. */
  async renew(sessionId: string, ttlMs?: number): Promise<string | null> {
    const held = await this.leases.findActiveByOwner({ type: 'session', id: sessionId });
    if (!held) return null;
    try {
      const lease = await this.leases.renew(
        held.lease.id,
        held.lease.fencingToken,
        ttlMs ?? this.defaultTtlMs,
      );
      return lease.expiresAt.toISOString();
    } catch (err) {
      if (err instanceof LeaseNotHeldError) return null;
      throw err;
    }
  }

  /** End the session and free its device. Returns false when it held nothing. */
  async end(sessionId: string, reason = 'session_ended'): Promise<boolean> {
    const held = await this.leases.findActiveByOwner({ type: 'session', id: sessionId });
    if (!held) return false;
    const { lease, device } = held;
    if (device.nodeId) {
      // Best effort: the lease ends in the database whether or not the Node hears about it.
      await this.gateway
        .sendCommand(device.nodeId, {
          commandType: 'lease.end',
          deviceUdid: device.udid,
          fencingToken: lease.fencingToken,
          timeoutMs: this.commandTimeoutMs,
          params: { lease_id: lease.id, reason },
        })
        .catch((err) => log.warn(`Session ${sessionId}: lease.end not delivered (${err.message})`));
    }
    return this.leases.release(lease.id, lease.fencingToken, reason);
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toDevice(device: LeasedDevice): AllocatedSession['device'] {
  return {
    id: device.id,
    udid: device.udid,
    nodeId: device.nodeId!,
    platform: device.platform,
    sdk: device.sdk,
  };
}
