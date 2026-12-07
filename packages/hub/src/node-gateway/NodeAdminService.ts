import { audited, type AuditSink } from '../audit/AuditService';
import type { AuditAction } from '../audit/AuditService';
import type { LeaseService } from '../lease/LeaseService';
import { messageText } from '../testcases/text';

export const DRAIN_REASON_MAX = 200;

export interface NodeState {
  id: string;
  name: string;
  drainedAt: Date | null;
  drainReason: string | null;
  revokedAt: Date | null;
}

const STATE = {
  id: true,
  name: true,
  drainedAt: true,
  drainReason: true,
  revokedAt: true,
} as const;

/**
 * What an admin does to a Node: drain, undrain, revoke and restore (ADR-0063). Every method takes
 * the organisation and answers null for a Node that is not its own.
 */
export class NodeAdminService {
  constructor(
    private readonly db: any,
    private readonly leases: LeaseService,
    private readonly gateway: { disconnect(nodeId: string): void },
    private readonly audit?: AuditSink,
  ) {}

  drain(orgId: string, nodeId: string, reason?: string | null): Promise<NodeState | null> {
    return this.change(orgId, nodeId, 'node.drain', (node) =>
      this.db.node.update({
        where: { id: node.id },
        data: {
          // A second drain keeps when the first began.
          drainedAt: node.drainedAt ?? new Date(),
          drainReason: reason ? messageText(reason, DRAIN_REASON_MAX) : null,
        },
        select: STATE,
      }),
    );
  }

  undrain(orgId: string, nodeId: string): Promise<NodeState | null> {
    return this.change(orgId, nodeId, 'node.undrain', (node) =>
      this.db.node.update({
        where: { id: node.id },
        data: { drainedAt: null, drainReason: null },
        select: STATE,
      }),
    );
  }

  revoke(orgId: string, nodeId: string): Promise<NodeState | null> {
    return this.change(orgId, nodeId, 'node.revoke', async (node) => {
      // Committed first: from here no grant starts on its devices and the name cannot enroll.
      // If ending the leases then fails, revoking again finishes the job.
      const state = await this.db.node.update({
        where: { id: node.id },
        data: {
          revokedAt: node.revokedAt ?? new Date(),
          credentialHash: null,
          certificateSha256: null,
          certificatePinnedAt: null,
          // Its capture CA's key is on the host that is no longer trusted (ADR-0034).
          captureCaPem: null,
          // Revoked replaces draining: a restored Node starts clean.
          drainedAt: null,
          drainReason: null,
          // Another Hub holding the connection drops it at the next heartbeat.
          status: 'OFFLINE',
        },
        select: STATE,
      });
      try {
        await this.leases.endForRevokedNode(node.id);
      } finally {
        // After the leases: closing the connection writes the same device rows.
        this.gateway.disconnect(node.id);
      }
      return state;
    });
  }

  /** Lets the name enroll again; the Node still needs a new enrollment token. */
  restore(orgId: string, nodeId: string): Promise<NodeState | null> {
    return this.change(orgId, nodeId, 'node.restore', (node) =>
      this.db.node.update({ where: { id: node.id }, data: { revokedAt: null }, select: STATE }),
    );
  }

  private async change(
    orgId: string,
    nodeId: string,
    action: AuditAction,
    run: (node: NodeState) => Promise<NodeState>,
  ): Promise<NodeState | null> {
    const node: NodeState | null = await this.db.node.findFirst({
      where: { id: nodeId, organizationId: orgId },
      select: STATE,
    });
    if (!node) return null;
    return audited(
      this.audit,
      { orgId, action, target: { type: 'node', id: node.id }, detail: { name: node.name } },
      () => run(node),
    );
  }
}
