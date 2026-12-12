import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import type { AuditActor } from '../audit/context';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { randomToken, safeEqual, sha256Hex } from '../auth/secrets';

const log = createLogger('NodeEnrollment');

/**
 * Node enrollment (docs/adr/0016-node-mtls-and-enrollment.md). An organisation admin issues a
 * single-use token, `xne_<secret>`, bound to their organisation; a Node presents it once in
 * `node.hello` and joins that organisation. Only the SHA-256 is stored; the token is shown once.
 * The optional Hub-wide `XENON_NODE_TOKEN` is a shared enrollment: reusable, and only into the
 * default organisation. Unset, only organisation tokens enroll.
 */

export const ENROLLMENT_TOKEN_PREFIX = 'xne_';
/** One hour unless the issuer says otherwise; never more than a week. */
export const DEFAULT_TOKEN_TTL_MS = 60 * 60_000;
export const MAX_TOKEN_TTL_MS = 7 * 24 * 60 * 60_000;

export type EnrollmentTokenState = 'active' | 'used' | 'expired' | 'revoked';

/** A token as callers see it. Never carries the secret or its hash. */
export interface EnrollmentTokenRecord {
  id: string;
  orgId: string;
  name: string;
  state: EnrollmentTokenState;
  createdBy: { type: string; id: string };
  expiresAt: Date;
  usedAt: Date | null;
  usedByNodeId: string | null;
  revokedAt: Date | null;
  createdAt: Date;
}

function stateOf(row: any, now: number): EnrollmentTokenState {
  if (row.revokedAt) return 'revoked';
  if (row.usedAt) return 'used';
  if (new Date(row.expiresAt).getTime() <= now) return 'expired';
  return 'active';
}

function toRecord(row: any, now = Date.now()): EnrollmentTokenRecord {
  return {
    id: row.id,
    orgId: row.organizationId,
    name: row.name,
    state: stateOf(row, now),
    createdBy: { type: row.createdByType, id: row.createdById },
    expiresAt: row.expiresAt,
    usedAt: row.usedAt ?? null,
    usedByNodeId: row.usedByNodeId ?? null,
    revokedAt: row.revokedAt ?? null,
    createdAt: row.createdAt,
  };
}

/** The Node's side of an enrollment: what it said in `node.hello` and how it connected. */
export interface EnrollmentRequest {
  token: string;
  name: string;
  /** SHA-256 of the client certificate it presented; null where none is asked for. */
  certificateSha256: string | null;
  /** Columns written on the Node row besides identity (agent version, status...). */
  facts: Record<string, unknown>;
  /** The freshly generated credential's hash. */
  credentialHash: string;
  ip: string | null;
}

export type EnrollmentResult =
  | { ok: true; node: { id: string; name: string; organizationId: string } }
  | { ok: false; reason: string };

/** Refuses an enrollment from inside the transaction, so nothing it did is kept. */
class Refusal extends Error {}

export class NodeEnrollmentService {
  constructor(
    private readonly db: any,
    private readonly options: {
      /** XENON_NODE_TOKEN: the optional, reusable shared token into the default organisation. */
      legacyToken?: string | null;
      audit?: AuditSink;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Issues a token for `orgId`; the secret is returned here once and never again. */
  async create(input: {
    orgId: string;
    createdBy: { type: string; id: string };
    name?: string;
    ttlMs?: number;
  }): Promise<{ token: string; record: EnrollmentTokenRecord }> {
    const ttlMs = input.ttlMs ?? DEFAULT_TOKEN_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TOKEN_TTL_MS) {
      throw new RangeError('an enrollment token lives between one minute and seven days');
    }
    const token = `${ENROLLMENT_TOKEN_PREFIX}${randomToken(32)}`;
    const name = input.name?.trim() || 'Node enrollment';
    const row = await this.db.nodeEnrollmentToken.create({
      data: {
        organizationId: input.orgId,
        name,
        tokenHash: sha256Hex(token),
        createdByType: input.createdBy.type,
        createdById: input.createdBy.id,
        expiresAt: new Date(this.now() + ttlMs),
      },
    });
    await this.options.audit?.record({
      orgId: input.orgId,
      action: 'node_enrollment_token.create',
      target: { type: 'node_enrollment_token', id: row.id },
      detail: { name, expiresAt: row.expiresAt.toISOString() },
    });
    return { token, record: toRecord(row, this.now()) };
  }

  async list(orgId: string): Promise<EnrollmentTokenRecord[]> {
    const rows = await this.db.nodeEnrollmentToken.findMany({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const now = this.now();
    return rows.map((row: any) => toRecord(row, now));
  }

  /**
   * Revokes an unused token. `missing` for another organisation's token as for one that never
   * existed; `spent` when it was already used or revoked.
   */
  async revoke(orgId: string, id: string): Promise<'revoked' | 'missing' | 'spent'> {
    const row = await this.db.nodeEnrollmentToken.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!row) return 'missing';
    const done = await this.db.nodeEnrollmentToken.updateMany({
      where: { id, organizationId: orgId, usedAt: null, revokedAt: null },
      data: { revokedAt: new Date(this.now()) },
    });
    if (done.count !== 1) return 'spent';
    await this.options.audit?.record({
      orgId,
      action: 'node_enrollment_token.revoke',
      target: { type: 'node_enrollment_token', id },
      detail: { name: row.name },
    });
    return 'revoked';
  }

  /**
   * Enrolls the Node in `request` (creating it, or replacing the credential and certificate of the
   * same name in the same organisation). An organisation token is spent in the same transaction
   * that writes the Node, so a refused or failed enrollment leaves it unused, and two Nodes racing
   * with one token cannot both get in. Never throws for a refusal; audits it when the token names
   * an organisation.
   */
  async enroll(request: EnrollmentRequest): Promise<EnrollmentResult> {
    const legacy = this.options.legacyToken;
    if (legacy && safeEqual(request.token, legacy)) return this.enrollLegacy(request);

    const row = request.token.startsWith(ENROLLMENT_TOKEN_PREFIX)
      ? await this.db.nodeEnrollmentToken.findUnique({
          where: { tokenHash: sha256Hex(request.token) },
        })
      : null;
    // An unknown token names no organisation, so there is nowhere to audit it.
    if (!row) return { ok: false, reason: 'enrollment token rejected' };

    const orgId: string = row.organizationId;
    const audit = (outcome: 'success' | 'failure', extra: Record<string, any>) =>
      this.options.audit?.record({
        orgId,
        action: 'node.enroll',
        outcome,
        actor: extra.actor ?? { type: 'anonymous', id: 'anonymous' },
        ip: request.ip,
        target: extra.target ?? null,
        reason: extra.reason ?? null,
        detail: {
          name: request.name,
          via: 'enrollment_token',
          tokenId: row.id,
          certificate: request.certificateSha256 !== null,
          ...(extra.detail ?? {}),
        },
      });

    try {
      const { node, replaced } = await this.db.$transaction(async (tx: any) => {
        const existing = await tx.node.findUnique({ where: { name: request.name } });
        if (existing && existing.organizationId !== orgId) {
          throw new Refusal('this Node name is enrolled in another organisation');
        }
        const now = new Date(this.now());
        const spent = await tx.nodeEnrollmentToken.updateMany({
          where: { id: row.id, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });
        if (spent.count !== 1) {
          const state = stateOf(row, now.getTime());
          throw new Refusal(
            `enrollment token rejected: ${state === 'active' || state === 'used' ? 'already used' : state}`,
          );
        }
        const node = await this.writeNode(tx, request, orgId);
        await tx.nodeEnrollmentToken.update({
          where: { id: row.id },
          data: { usedByNodeId: node.id },
        });
        return { node, replaced: existing !== null };
      });
      await audit('success', {
        actor: nodeActor(node.id),
        target: { type: 'node', id: node.id },
        detail: { replaced },
      });
      return { ok: true, node };
    } catch (err) {
      const reason = err instanceof Refusal ? err.message : 'enrollment failed; try again';
      if (!(err instanceof Refusal)) log.error(`Enrollment of ${request.name} failed: ${err}`);
      await audit('failure', { reason });
      return { ok: false, reason };
    }
  }

  private async enrollLegacy(request: EnrollmentRequest): Promise<EnrollmentResult> {
    const audit = (orgId: string, outcome: 'success' | 'failure', extra: Record<string, any>) =>
      this.options.audit?.record({
        orgId,
        action: 'node.enroll',
        outcome,
        actor: extra.actor ?? { type: 'anonymous', id: 'anonymous' },
        ip: request.ip,
        target: extra.target ?? null,
        reason: extra.reason ?? null,
        detail: {
          name: request.name,
          via: 'legacy_token',
          certificate: request.certificateSha256 !== null,
          ...(extra.detail ?? {}),
        },
      });
    try {
      const { node, replaced } = await this.db.$transaction(async (tx: any) => {
        const existing = await tx.node.findUnique({ where: { name: request.name } });
        // The shared token reaches the default organisation only: it must never take over a Node
        // that an organisation enrolled with its own token.
        if (existing && existing.organizationId !== DEFAULT_ORG_ID) {
          throw new Refusal('this Node name is enrolled in another organisation');
        }
        const node = await this.writeNode(tx, request, DEFAULT_ORG_ID);
        return { node, replaced: existing !== null };
      });
      await audit(DEFAULT_ORG_ID, 'success', {
        actor: nodeActor(node.id),
        target: { type: 'node', id: node.id },
        detail: { replaced },
      });
      return { ok: true, node };
    } catch (err) {
      const reason = err instanceof Refusal ? err.message : 'enrollment failed; try again';
      if (!(err instanceof Refusal)) log.error(`Enrollment of ${request.name} failed: ${err}`);
      // The organisation that owns the name is the one whose Node someone tried to take over.
      const owner = await this.db.node
        .findUnique({ where: { name: request.name }, select: { organizationId: true } })
        .catch(() => null);
      await audit(owner?.organizationId ?? DEFAULT_ORG_ID, 'failure', { reason });
      return { ok: false, reason };
    }
  }

  /** Enrolling an existing name replaces its credential and pin: the old holder is locked out. */
  private async writeNode(tx: any, request: EnrollmentRequest, orgId: string) {
    // Locked, so a revocation committing meanwhile cannot be overwritten (ADR-0063).
    const [held] = await tx.$queryRawUnsafe(
      `SELECT revoked_at AS "revokedAt" FROM nodes WHERE name = $1 FOR UPDATE`,
      request.name,
    );
    if (held?.revokedAt) {
      throw new Refusal('this Node was revoked; restore it before enrolling it again');
    }
    const identity = {
      credentialHash: request.credentialHash,
      certificateSha256: request.certificateSha256,
      certificatePinnedAt: request.certificateSha256 ? new Date(this.now()) : null,
    };
    return tx.node.upsert({
      where: { name: request.name },
      create: { name: request.name, organizationId: orgId, ...identity, ...request.facts },
      update: { ...identity, ...request.facts },
      select: { id: true, name: true, organizationId: true },
    });
  }
}

export function nodeActor(nodeId: string): AuditActor {
  return { type: 'node', id: nodeId };
}
