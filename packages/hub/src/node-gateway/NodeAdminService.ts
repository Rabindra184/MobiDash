import { audited, type AuditSink } from '../audit/AuditService';
import type { AuditAction } from '../audit/AuditService';
import type { LeaseService } from '../lease/LeaseService';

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
          drainReason: reason?.slice(0, DRAIN_REASON_MAX) || null,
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
      const state = await this.db.$transaction(async (tx: any) => {
        // The row first: enrollment locks it too, and every grant after this sees it revoked.
        const row = await tx.node.update({
          where: { id: node.id },
          data: {
            revokedAt: node.revokedAt ?? new Date(),
            credentialHash: null,
            certificateSha256: null,
            certificatePinnedAt: null,
            // Another Hub holding the connection drops it at the next heartbeat.
            status: 'OFFLINE',
          },
          select: STATE,
        });
        await this.leases.endForRevokedNodeTx(tx, node.id);
        return row;
      });
      this.gateway.disconnect(node.id);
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
