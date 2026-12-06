import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { Principal } from '../auth/principal';

const NOW = `(now() AT TIME ZONE 'utc')`;
/** 24 hours, `XENON_MANUAL_SESSION_GRACE_HOURS`'s default; the Hub passes the configured value. */
const DEFAULT_GRACE_MS = 24 * 3_600_000;

/**
 * The one test for an unkept manual session (the dashboard's take control, not yet kept): every
 * reader that hides them splices this in, so they cannot drift apart. `alias` names the
 * `"Session"` table in the caller's query.
 */
export const UNKEPT_MANUAL_SQL = (alias: string): string =>
  `(${alias}.origin = 'manual' AND ${alias}.kept_at IS NULL)`;

/**
 * A manual session already purged: its request (which outlives it) says manual and its history
 * row is gone. Nothing may land under it again, nor be kept back from deletion. `sessionId` and
 * `orgId` are SQL expressions in the caller's query.
 */
export const PURGED_MANUAL_SQL = (sessionId: string, orgId: string): string =>
  `(EXISTS (SELECT 1 FROM session_requests pq
             WHERE pq.id = ${sessionId} AND pq.organization_id = ${orgId} AND pq.manual)
    AND NOT EXISTS (SELECT 1 FROM "Session" ps WHERE ps.id = ${sessionId}))`;

/** Why a manual session was kept: the tester's Keep, evidence they stored, or the migration. */
export type KeptReason = 'keep' | 'recording' | 'screenshot' | 'mark' | 'bookmark' | 'backfill';

/** What a storing route or a Node's upload is told when `ManualNotKeptError` refuses it. */
export const MANUAL_NOT_KEPT_MESSAGE = 'the tester has not kept this session';

/** Someone other than its creator tried to store something under an unkept manual session. */
export class ManualNotKeptError extends Error {
  readonly code = 'manual_not_kept';
  constructor() {
    super(
      'The tester has not kept this manual session, so nothing can be stored under it: ' +
        'only the person who took control can keep it',
    );
    this.name = 'ManualNotKeptError';
  }
}

/** Only the session's creator keeps it; admins may watch, control and end it, but not keep it. */
export class NotSessionCreatorError extends Error {
  readonly code = 'not_session_creator';
  constructor() {
    super('Only the person who started this session can keep it');
    this.name = 'NotSessionCreatorError';
  }
}

interface LockedSession {
  origin: string;
  kept_at: Date | null;
  created_by_type: string | null;
  created_by_id: string | null;
}

/**
 * Whether a manual session becomes session history. The session row is locked for the decision,
 * so a keep and the purge sweep (`FOR UPDATE SKIP LOCKED`, then `kept_at IS NULL` re-checked)
 * serialise: whichever commits first wins, and a kept row is never deleted.
 */
export class ManualSessions {
  constructor(
    private readonly db: any,
    private readonly audit?: AuditSink,
    /** How long an ended, unkept manual session stays before it is purged. */
    readonly graceMs: number = DEFAULT_GRACE_MS,
  ) {}

  /** When an unkept session that ended at `endedAt` is purged; null while it runs. */
  purgeAt(endedAt: string | Date | null): string | null {
    return endedAt === null
      ? null
      : new Date(new Date(endedAt).getTime() + this.graceMs).toISOString();
  }

  /**
   * Keep a manual session. `null` when the session is not in `p`'s organisation. With a caller's
   * `tx` the row stays locked until that transaction ends, and the audit record is written
   * before it commits (so it stands even if the caller then rolls back).
   */
  async keep(
    p: Principal,
    sessionId: string,
    reason: KeptReason,
    tx?: any,
  ): Promise<'kept' | 'already' | 'not_manual' | null> {
    const result = tx
      ? await this.keepTx(tx, p, sessionId, reason)
      : await this.db.$transaction((t: any) => this.keepTx(t, p, sessionId, reason));
    if (result === 'kept') await this.recordKeep(p, sessionId, reason);
    return result;
  }

  /**
   * Call before storing anything under a session (a screenshot, a recording, a mark, a
   * bookmark): nothing is stored under an unkept manual session. Its creator's action keeps it;
   * anyone else is refused. A test session or a kept one passes untouched.
   *
   * False when there is no session row in `p`'s organisation: another organisation's (the
   * caller's own lookup answers that) or one the purge sweep deleted since that lookup. A caller
   * storing in `tx` must then store nothing, or it would file rows under a purged id.
   */
  async beforeStore(
    p: Principal,
    sessionId: string,
    reason: Exclude<KeptReason, 'keep' | 'backfill'>,
    tx?: any,
  ): Promise<boolean> {
    const run = async (t: any): Promise<{ found: boolean; kept: boolean }> => {
      const row = await this.lock(t, p.orgId, sessionId);
      if (!row) return { found: false, kept: false };
      if (row.origin !== 'manual' || row.kept_at !== null) return { found: true, kept: false };
      if (!isCreator(p, row)) throw new ManualNotKeptError();
      return { found: true, kept: (await this.keepTx(t, p, sessionId, reason)) === 'kept' };
    };
    const { found, kept } = tx ? await run(tx) : await this.db.$transaction(run);
    if (kept) await this.recordKeep(p, sessionId, reason);
    return found;
  }

  /**
   * True when nothing may be uploaded under the session: it is manual and unkept, or manual and
   * already purged (a Node's late upload names an id whose row the sweep deleted).
   */
  async refusesUploads(sessionId: string, orgId: string): Promise<boolean> {
    const rows: unknown[] = await this.db.$queryRawUnsafe(
      `SELECT 1
        WHERE EXISTS (SELECT 1 FROM "Session" s
                       WHERE s.id = $1 AND s.organization_id = $2 AND ${UNKEPT_MANUAL_SQL('s')})
           OR ${PURGED_MANUAL_SQL('$1', '$2')}`,
      sessionId,
      orgId,
    );
    return rows.length > 0;
  }

  /** True when the session is in `orgId`, manual and not kept. */
  async isUnkept(sessionId: string, orgId: string): Promise<boolean> {
    const rows: unknown[] = await this.db.$queryRawUnsafe(
      `SELECT 1 FROM "Session" s
        WHERE s.id = $1 AND s.organization_id = $2 AND ${UNKEPT_MANUAL_SQL('s')}`,
      sessionId,
      orgId,
    );
    return rows.length > 0;
  }

  /** Why and when the session was kept; null when it is not in `orgId` or not kept. */
  async keptOf(
    sessionId: string,
    orgId: string,
  ): Promise<{ keptReason: KeptReason; keptAt: Date } | null> {
    const rows: { kept_reason: KeptReason; kept_at: Date }[] = await this.db.$queryRawUnsafe(
      `SELECT s.kept_reason, s.kept_at FROM "Session" s
        WHERE s.id = $1 AND s.organization_id = $2 AND s.kept_at IS NOT NULL`,
      sessionId,
      orgId,
    );
    return rows[0] ? { keptReason: rows[0].kept_reason, keptAt: rows[0].kept_at } : null;
  }

  private async keepTx(
    tx: any,
    p: Principal,
    sessionId: string,
    reason: KeptReason,
  ): Promise<'kept' | 'already' | 'not_manual' | null> {
    const row = await this.lock(tx, p.orgId, sessionId);
    if (!row) return null;
    if (!isCreator(p, row)) throw new NotSessionCreatorError();
    const set: number = await tx.$executeRawUnsafe(
      `UPDATE "Session"
          SET kept_at = ${NOW}, kept_by_type = $2, kept_by_id = $3, kept_reason = $4
        WHERE id = $1 AND origin = 'manual' AND kept_at IS NULL`,
      sessionId,
      p.actor.type,
      p.actor.id,
      reason,
    );
    if (set > 0) return 'kept';
    return row.origin === 'manual' ? 'already' : 'not_manual';
  }

  private async recordKeep(p: Principal, sessionId: string, reason: KeptReason): Promise<void> {
    await this.audit?.record({
      orgId: p.orgId,
      action: 'session.keep',
      target: { type: 'session', id: sessionId },
      outcome: 'success',
      detail: { reason },
      actor: actorOf(p),
    });
  }

  /** The session row, locked, with its request's creator (none: a row without a request). */
  private async lock(tx: any, orgId: string, sessionId: string): Promise<LockedSession | null> {
    const rows: LockedSession[] = await tx.$queryRawUnsafe(
      `SELECT s.origin, s.kept_at, r.created_by_type, r.created_by_id
         FROM "Session" s LEFT JOIN session_requests r ON r.id = s.id
        WHERE s.id = $1 AND s.organization_id = $2
          FOR UPDATE OF s`,
      sessionId,
      orgId,
    );
    return rows[0] ?? null;
  }
}

function isCreator(p: Principal, row: LockedSession): boolean {
  return row.created_by_type === p.actor.type && row.created_by_id === p.actor.id;
}
