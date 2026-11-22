import { randomUUID } from 'crypto';
import {
  DeviceEvent as E,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon/core';
import type { nodeProtocol } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { LeaseService } from '../lease/LeaseService';

const log = createLogger('DeviceRegistry');

export interface RegistryNode {
  id: string;
  name: string;
}

export interface ReconcileSummary {
  reported: number;
  added: number;
  disconnected: number;
}

/** States from which an unplugged device moves to DISCONNECTED. */
const ATTACHED_STATES = Object.values(DeviceState).filter((s) => canTransition(s, E.DISCONNECT));

/**
 * Where a device should be after the Node reported it, given where it was.
 * A device that is busy (leased, executing, in cleanup) is left alone. One that still holds an
 * earlier session's data (`cleanupPending`) goes to CLEANUP rather than back to the pool.
 */
export function settleReportedState(
  current: DeviceState,
  ready: boolean,
  heldBy: 'OWNERSHIP' | 'RESERVATION' | null,
  cleanupPending = false,
): DeviceState {
  let state = current;
  const step = (event: E) => {
    if (canTransition(state, event)) state = transition(state, event);
  };
  if (state === DeviceState.DISCONNECTED) step(E.RECONNECT);
  if (state === DeviceState.DISCOVERED) step(E.REGISTER);
  if (ready) {
    // A session still holding the device keeps it; otherwise wipe what the last one left.
    if (state === DeviceState.RECOVERING && cleanupPending && heldBy !== 'OWNERSHIP') {
      step(E.CLEANUP_REQUIRED);
    }
    step(E.READY);
    // Whoever held the device while it was away still holds it.
    if (state === DeviceState.AVAILABLE && heldBy === 'OWNERSHIP') step(E.LEASE);
    else if (state === DeviceState.AVAILABLE && heldBy === 'RESERVATION') step(E.RESERVE);
  } else if (state === DeviceState.AVAILABLE) {
    // Visible but unusable (unauthorized, locked): must not be handed out.
    step(E.DISCONNECT);
  }
  return state;
}

/**
 * Persists what Nodes report about their devices. The Node says what is attached; this class
 * decides the lifecycle state. It never touches leases.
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

      for (const reported of devices) {
        const current = byUdid.get(reported.udid);
        const deviceType = reported.device_type ?? 'real';
        const facts = {
          platform: reported.platform,
          sdk: reported.os_version,
          name: reported.name ?? reported.model ?? 'unknown',
          deviceType,
          realDevice: deviceType === 'real',
          nodeId: node.id,
          ...organization,
          reportedReady: reported.ready,
        };

        if (!current) {
          await tx.device.upsert({
            where: { udid_host: { udid: reported.udid, host: node.name } },
            create: {
              udid: reported.udid,
              host: node.name,
              organizationId: DEFAULT_ORG_ID,
              ...facts,
              lifecycleState: settleReportedState(DeviceState.DISCOVERED, reported.ready, null),
            },
            // A row left over from before this Node had an id: adopt it, state settles below.
            update: facts,
          });
          summary.added++;
          continue;
        }

        const before = current.lifecycleState as DeviceState;
        let heldBy: 'OWNERSHIP' | 'RESERVATION' | null = null;
        if (before === DeviceState.DISCONNECTED) {
          const live: { kind: string }[] = await tx.deviceLease.findMany({
            where: { deviceId: current.id, state: 'ACTIVE', expiresAt: { gt: new Date() } },
            select: { kind: true },
          });
          if (live.some((l) => l.kind === 'OWNERSHIP')) heldBy = 'OWNERSHIP';
          else if (live.some((l) => l.kind === 'RESERVATION')) heldBy = 'RESERVATION';
        }
        const after = settleReportedState(
          before,
          reported.ready,
          heldBy,
          current.cleanupId != null,
        );

        await tx.device.update({ where: { id: current.id }, data: facts });
        if (after !== before) {
          // A new cleanup round: a fresh id, so the Node does not replay an earlier answer.
          const round =
            after === DeviceState.CLEANUP
              ? { cleanupId: randomUUID(), cleanupAttempts: 0, cleanupNotBefore: null }
              : {};
          // Compare-and-set: a lease granted since we read the row must not be overwritten.
          await tx.device.updateMany({
            where: { id: current.id, lifecycleState: before },
            data: { lifecycleState: after, ...round },
          });
          if (after === DeviceState.CLEANUP) {
            log.info(`Device ${reported.udid} is back; cleaning it before it is used`);
          }
        }
      }

      const reportedUdids = new Set(devices.map((d) => d.udid));
      const missing = known.filter((d) => !reportedUdids.has(d.udid)).map((d) => d.id);
      if (missing.length > 0) {
        await tx.device.updateMany({
          where: { id: { in: missing } },
          data: { reportedReady: false },
        });
        const result = await tx.device.updateMany({
          where: { id: { in: missing }, lifecycleState: { in: ATTACHED_STATES } },
          data: { lifecycleState: DeviceState.DISCONNECTED },
        });
        summary.disconnected = result.count;
      }

      log.info(
        `Node ${node.name}: ${summary.reported} reported, ${summary.added} new, ${summary.disconnected} disconnected`,
      );
      return summary;
    });
  }

  /** The Node went away: none of its devices can be reached. Leases are left to expire. */
  async markNodeDisconnected(nodeId: string): Promise<number> {
    await this.db.device.updateMany({ where: { nodeId }, data: { reportedReady: false } });
    const result = await this.db.device.updateMany({
      where: { nodeId, lifecycleState: { in: ATTACHED_STATES } },
      data: { lifecycleState: DeviceState.DISCONNECTED },
    });
    return result.count;
  }
}
