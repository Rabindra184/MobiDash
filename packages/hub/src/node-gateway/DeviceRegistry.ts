import { randomUUID } from 'crypto';
import {
  ConnectionEvent,
  ConnectionState,
  DeviceEvent as E,
  DeviceState,
  canTransition,
  connectionTransition,
  createLogger,
  reportedConnectionEvent,
  transition,
} from '@xenon/core';
import type { nodeProtocol } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { deviceCauseTx } from '../device/deviceHistory';
import { LeaseService } from '../lease/LeaseService';

const log = createLogger('DeviceRegistry');

export interface RegistryNode {
  id: string;
  name: string;
}

export interface ReconcileSummary {
  reported: number;
  added: number;
  /** Devices that became unreachable with this report (missing from it). */
  disconnected: number;
}

/**
 * Where a device's lifecycle should be after its Node reported it. Only the first reports move
 * it: a newly seen device is registered, and becomes AVAILABLE the first time it is ready. After
 * that, readiness is the connection state's business and the lifecycle is left alone, so a
 * leased, reserved or cleaning device keeps its state across unplugs and Node outages.
 */
export function settleReportedLifecycle(
  current: DeviceState,
  ready: boolean,
): { state: DeviceState; events: E[] } {
  let state = current;
  const events: E[] = [];
  const step = (event: E) => {
    if (!canTransition(state, event)) return;
    state = transition(state, event);
    events.push(event);
  };
  step(E.REGISTER);
  if (ready) step(E.READY);
  return { state, events };
}

/**
 * Persists what Nodes report about their devices. The Node says what is attached and whether it is
 * usable; this class turns that into the connection state, and moves the lifecycle state only for
 * a newly seen device. It never touches leases.
 */
export class DeviceRegistry {
  private readonly leases: LeaseService;

  constructor(private readonly db: any) {
    this.leases = new LeaseService(db);
  }

  /** Apply a full inventory snapshot from one Node. */
  async reconcile(
    node: RegistryNode,
    devices: nodeProtocol.ReportedDevice[],
  ): Promise<ReconcileSummary> {
    return this.db.$transaction(async (tx: any) => {
      // A device belongs to its Node's organisation. Read it every time: moving a Node (a direct
      // update for now) moves its devices on the next inventory.
      const owner = await tx.node.findUnique({
        where: { id: node.id },
        select: { organizationId: true },
      });
      // Without a Node row (callers that report for an id never enrolled) devices keep the
      // organisation they have, and new ones join the default.
      const organization = owner ? { organizationId: owner.organizationId as string } : {};
      if (owner) {
        // The Node moved: its devices move with it, reported or not, and no lease of the old
        // organisation survives on them. Done before reading the devices, whose states it changes.
        await this.leases.endOutsideOrgTx(tx, node.id, owner.organizationId);
        await tx.device.updateMany({
          where: { nodeId: node.id, organizationId: { not: owner.organizationId } },
          data: { organizationId: owner.organizationId },
        });
      }
      const known: any[] = await tx.device.findMany({ where: { nodeId: node.id } });
      const byUdid = new Map(known.map((d) => [d.udid as string, d]));
      const summary: ReconcileSummary = { reported: devices.length, added: 0, disconnected: 0 };

      const actor = { type: 'node', id: node.id };
      for (const reported of devices) {
        const current = byUdid.get(reported.udid);
        const deviceType = reported.device_type ?? 'real';
        const connectionEvent = reportedConnectionEvent(reported.ready);
        const facts = {
          platform: reported.platform,
          sdk: reported.os_version,
          name: reported.name ?? reported.model ?? 'unknown',
          // Null included, like the capabilities: what the Node says now (ADR-0020).
          model: reported.model ?? null,
          manufacturer: reported.manufacturer ?? null,
          deviceType,
          realDevice: deviceType === 'real',
          nodeId: node.id,
          ...organization,
          reportedReady: reported.ready,
          // Written on every report, null included, so a downgraded Node leaves no stale list.
          reportedCapabilities: reported.capabilities
            ? JSON.stringify(reported.capabilities)
            : null,
        };

        if (!current) {
          const settled = settleReportedLifecycle(DeviceState.DISCOVERED, reported.ready);
          await deviceCauseTx(tx, {
            cause: 'inventory',
            event: settled.events.join('+') || null,
            connectionEvent,
            actor,
            ref: node.id,
          });
          await tx.device.upsert({
            where: { udid_host: { udid: reported.udid, host: node.name } },
            create: {
              udid: reported.udid,
              host: node.name,
              organizationId: DEFAULT_ORG_ID,
              ...facts,
              lifecycleState: settled.state,
              connectionState: connectionTransition(ConnectionState.DISCONNECTED, connectionEvent),
            },
            // A row left over from before this Node had an id: adopt it, lifecycle settles on the
            // next report.
            update: {
              ...facts,
              connectionState: connectionTransition(ConnectionState.DISCONNECTED, connectionEvent),
            },
          });
          summary.added++;
          continue;
        }

        const before = current.lifecycleState as DeviceState;
        const wasConnected = current.connectionState === ConnectionState.CONNECTED;
        const connection = connectionTransition(
          current.connectionState as ConnectionState,
          connectionEvent,
        );
        await deviceCauseTx(tx, { cause: 'inventory', connectionEvent, actor, ref: node.id });
        await tx.device.update({
          where: { id: current.id },
          data: { ...facts, connectionState: connection },
        });

        if (!wasConnected && connection === ConnectionState.CONNECTED) {
          // Back after an unplug or outage with a cleanup still owed: a new round, with a fresh
          // id, so the Node does not replay an answer it gave before the device went away.
          const rotated = await tx.device.updateMany({
            where: { id: current.id, lifecycleState: DeviceState.CLEANUP },
            data: { cleanupId: randomUUID(), cleanupAttempts: 0, cleanupNotBefore: null },
          });
          if (rotated.count > 0) {
            log.info(`Device ${reported.udid} is back; cleaning it before it is used`);
          }
        }

        const settled = settleReportedLifecycle(before, reported.ready);
        if (settled.state !== before) {
          await deviceCauseTx(tx, {
            cause: 'inventory',
            event: settled.events.join('+'),
            actor,
            ref: node.id,
          });
          // Compare-and-set: a lease granted since we read the row must not be overwritten.
          await tx.device.updateMany({
            where: { id: current.id, lifecycleState: before },
            data: { lifecycleState: settled.state },
          });
        }
      }

      const reportedUdids = new Set(devices.map((d) => d.udid));
      const missing = known.filter((d) => !reportedUdids.has(d.udid)).map((d) => d.id);
      if (missing.length > 0) {
        await deviceCauseTx(tx, {
          cause: 'inventory.missing',
          connectionEvent: ConnectionEvent.LOST,
          actor,
          ref: node.id,
        });
        await tx.device.updateMany({
          where: { id: { in: missing } },
          data: { reportedReady: false },
        });
        // The lifecycle is untouched: a leased device that is unplugged is still leased.
        const result = await tx.device.updateMany({
          where: { id: { in: missing }, connectionState: { not: ConnectionState.DISCONNECTED } },
          data: { connectionState: ConnectionState.DISCONNECTED },
        });
        summary.disconnected = result.count;
      }

      log.info(
        `Node ${node.name}: ${summary.reported} reported, ${summary.added} new, ${summary.disconnected} disconnected`,
      );
      return summary;
    });
  }

  /**
   * The Node went away: none of its devices can be reached. Only their connection state changes;
   * leases are left to expire on their own clock.
   */
  async markNodeDisconnected(nodeId: string): Promise<number> {
    return this.db.$transaction(async (tx: any) => {
      await deviceCauseTx(tx, {
        cause: 'node.disconnected',
        connectionEvent: ConnectionEvent.LOST,
        actor: { type: 'node', id: nodeId },
        ref: nodeId,
      });
      await tx.device.updateMany({ where: { nodeId }, data: { reportedReady: false } });
      const result = await tx.device.updateMany({
        where: { nodeId, connectionState: { not: ConnectionState.DISCONNECTED } },
        data: { connectionState: ConnectionState.DISCONNECTED },
      });
      return result.count;
    });
  }
}
