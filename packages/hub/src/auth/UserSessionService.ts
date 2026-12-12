import type { AuditSink } from '../audit/AuditService';
import { createLogger } from '@xenon-device-management/core';
import type { CsrfTokenSource } from './middleware';
import type { ResolveOptions, SessionVerifier } from './PrincipalResolver';
import type { Principal, Role } from './principal';
import { randomToken, sha256Hex } from './secrets';
import { passwordsOff, ssoPolicyOf } from '../sso/localPasswords';

const log = createLogger('UserSessionService');

/** Whether local password sign-in into the organisation needs a second factor (ADR-0052). */
export async function requiresMfa(db: any, orgId: string): Promise<boolean> {
  const row = await db.orgSecuritySettings.findUnique({
    where: { organizationId: orgId },
    select: { mfaRequired: true },
  });
  return row?.mfaRequired === true;
}

/**
 * Whether a session counts as an SSO sign-in **of this organisation**: one recorded as SSO (or made
 * before methods were recorded) whose user signs in through this organisation's identity provider
 * (an identity row here). An SSO sign-in to another organisation does not carry its IdP's MFA here.
 */
export async function isSsoSessionIn(
  db: any,
  row: { userId: string; method?: string | null },
  orgId: string,
): Promise<boolean> {
  if (row.method && row.method !== 'sso') return false;
  return (
    (await db.userIdentity.count({ where: { userId: row.userId, organizationId: orgId } })) > 0
  );
}

export const SESSION_IDLE_MS = 12 * 60 * 60_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;
/** `last_seen_at` is written at most this often per session; the idle check tolerates the lag. */
const TOUCH_INTERVAL_MS = 60_000;

export interface UserSessionServiceOptions {
  /** The clock every expiry decision uses; injectable so tests need not sleep. */
  now?: () => Date;
  /** Where sign-ins and sign-outs are audited. */
  audit?: AuditSink;
}

/**
 * Browser sign-in sessions (`user_sessions`). The cookie holds a random 32-byte token; only its
 * SHA-256 is stored. Every `verify` reads the database, so a revocation, a disabled user or a
 * changed or removed membership takes effect on the next request.
 */
export class UserSessionService implements SessionVerifier, CsrfTokenSource {
  private readonly now: () => Date;

  constructor(
    private readonly db: any,
    options: UserSessionServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.audit = options.audit;
  }

  private readonly audit?: AuditSink;

  async create(
    userId: string,
    orgId: string,
    meta: {
      userAgent?: string;
      ip?: string;
      method?: 'password' | 'invite' | 'sso';
      /** The second factor this sign-in passed (ADR-0052); the session is then MFA-verified. */
      mfa?: 'totp' | 'recovery_code';
      /** A shorter absolute lifetime (an organisation's SSO maximum); never a longer one. */
      maxAgeMs?: number;
    },
  ): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
    // A bad cap must not quietly become the full 7 days.
    if (meta.maxAgeMs !== undefined && !(Number.isFinite(meta.maxAgeMs) && meta.maxAgeMs > 0)) {
      throw new Error('maxAgeMs must be a positive number of milliseconds');
    }
    const token = randomToken();
    const csrfToken = randomToken();
    const now = this.now();
    const lifetime = Math.min(SESSION_ABSOLUTE_MS, meta.maxAgeMs ?? SESSION_ABSOLUTE_MS);
    const expiresAt = new Date(now.getTime() + lifetime);
    await this.db.userSession.create({
      data: {
        userId,
        organizationId: orgId,
        tokenHash: sha256Hex(token),
        csrfToken,
        createdAt: now,
        lastSeenAt: now,
        expiresAt,
        userAgent: meta.userAgent ? meta.userAgent.slice(0, 512) : null,
        ipHash: meta.ip ? sha256Hex(meta.ip) : null,
        method: meta.method ?? 'password',
        mfaVerifiedAt: meta.mfa ? now : null,
      },
    });
    await this.audit?.record({
      orgId,
      action: 'auth.sign_in',
      actor: { type: 'user', id: userId },
      target: { type: 'user', id: userId },
      ...(meta.ip ? { ip: meta.ip } : {}),
      detail: { method: meta.method ?? 'password', ...(meta.mfa ? { mfa: meta.mfa } : {}) },
    });
    return { token, csrfToken, expiresAt };
  }

  /**
   * The principal for a session token, or null when it is unknown, revoked, idle for more than
   * 12 hours, older than 7 days, older than the user's last password change, its user is
   * disabled, or the user no longer belongs to the
   * selected organisation (platform admins keep it, as org admin). Slides the idle window, unless
   * `opts.touch` is false (a background re-check is not use).
   */
  async verify(token: string, opts: ResolveOptions = {}): Promise<Principal | null> {
    if (typeof token !== 'string' || token.length === 0 || token.length > 256) return null;
    const row = await this.db.userSession.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { user: true },
    });
    return this.principalOf(row, opts);
  }

  /**
   * `verify` by session id, for a credential minted from the session (a stream token) that must
   * stop when the session does. Never slides the idle window: watching is not the user's own use.
   */
  async verifyById(sessionId: string): Promise<Principal | null> {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    const row = await this.db.userSession.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });
    return this.principalOf(row, { touch: false });
  }

  /**
   * The user's principal in `orgId` for a credential minted by the user and meant to outlive the
   * browser session (a share link): null when the user is missing or not active, no longer belongs
   * to the organisation (platform admins keep it, as org admin), or changed their password after
   * `issuedAt`.
   */
  async principalForUser(userId: string, orgId: string, issuedAt: Date): Promise<Principal | null> {
    if (typeof userId !== 'string' || userId.length === 0) return null;
    const user = await this.db.user.findUnique({ where: { id: userId } });
    if (!user || user.status !== 'active') return null;
    if (user.passwordChangedAt && issuedAt.getTime() < user.passwordChangedAt.getTime())
      return null;
    const role = await this.roleIn(user, orgId);
    if (!role) return null;
    return {
      orgId,
      actor: { type: 'user', id: user.id },
      role,
      platformAdmin: !!user.platformAdmin,
      scopes: 'all',
      via: 'cookie',
    };
  }

  private async roleIn(user: any, orgId: string): Promise<Role | null> {
    const membership = await this.db.membership.findUnique({
      where: { userId_organizationId: { userId: user.id, organizationId: orgId } },
    });
    if (membership) return membership.role as Role;
    return user.platformAdmin ? 'org_admin' : null;
  }

  private async principalOf(row: any, opts: ResolveOptions): Promise<Principal | null> {
    if (!row || row.revokedAt) return null;
    const now = this.now().getTime();
    if (now >= row.expiresAt.getTime()) return null;
    if (now - row.lastSeenAt.getTime() > SESSION_IDLE_MS) return null;
    const user = row.user;
    if (!user || user.status !== 'active') return null;
    // Signed in before the password last changed: refused even if revoking it failed.
    if (user.passwordChangedAt && row.createdAt.getTime() < user.passwordChangedAt.getTime()) {
      return null;
    }

    const role = await this.roleIn(user, row.organizationId);
    if (!role) return null;

    if (opts.touch !== false) await this.touch(row, now);
    return {
      orgId: row.organizationId,
      actor: { type: 'user', id: user.id },
      role,
      platformAdmin: !!user.platformAdmin,
      scopes: 'all',
      sessionId: row.id,
      credentialExpiresAt: row.expiresAt.getTime(),
      via: 'cookie',
    };
  }

  /** The session's CSRF token while it is live (not revoked, not past its absolute expiry). */
  async csrfTokenFor(sessionId: string): Promise<string | null> {
    const row = await this.db.userSession.findUnique({
      where: { id: sessionId },
      select: { csrfToken: true, revokedAt: true, expiresAt: true },
    });
    if (!row || row.revokedAt || this.now().getTime() >= row.expiresAt.getTime()) return null;
    return row.csrfToken;
  }

  /** Records that this live session's user just passed a second factor (enrolled in it). */
  async markMfaVerified(sessionId: string): Promise<void> {
    await this.db.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { mfaVerifiedAt: this.now() },
    });
  }

  /** Ends one session: the user signing out. */
  async revoke(sessionId: string): Promise<void> {
    const { count } = await this.db.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: this.now() },
    });
    if (count > 0 && this.audit) {
      const row = await this.db.userSession.findUnique({ where: { id: sessionId } });
      if (row) {
        await this.audit.record({
          orgId: row.organizationId,
          action: 'auth.sign_out',
          target: { type: 'user', id: row.userId },
        });
      }
    }
  }

  /** Ends every live session of the user, except `exceptSessionId` when given. */
  async revokeAllForUser(userId: string, exceptSessionId?: string): Promise<void> {
    await this.db.userSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: this.now() },
    });
  }

  /**
   * Switches the session's organisation; the user must belong to it or be a platform admin. Into
   * an organisation with SSO enabled the session's expiry is cut to that organisation's SSO
   * maximum from now (never lengthened), and, when it has local passwords off, only a break-glass
   * member or someone who signs in there through SSO may switch in (a password session would get
   * round the rule otherwise). Into an organisation that requires a second factor (ADR-0052), a
   * session that came from a password without one may not switch in; SSO sessions may.
   */
  async selectOrganization(sessionId: string, orgId: string): Promise<void> {
    const row = await this.db.userSession.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });
    if (!row || row.revokedAt) throw new Error('Unknown session');
    const membership = await this.db.membership.findUnique({
      where: { userId_organizationId: { userId: row.userId, organizationId: orgId } },
    });
    if (!row.user?.platformAdmin) {
      if (!membership) throw new Error('User is not a member of this organisation');
    } else if (!(await this.db.organization.findUnique({ where: { id: orgId } }))) {
      throw new Error('Unknown organisation');
    }
    if (!row.mfaVerifiedAt && (await requiresMfa(this.db, orgId))) {
      if (!(await isSsoSessionIn(this.db, row, orgId))) {
        throw new Error('This organisation requires two-step sign-in');
      }
    }
    let expiresAt: Date = row.expiresAt;
    const policy = await ssoPolicyOf(this.db, orgId);
    if (policy?.enabled) {
      if (passwordsOff(policy) && !membership?.breakGlass) {
        const viaSso = await this.db.userIdentity.count({
          where: { userId: row.userId, organizationId: orgId },
        });
        if (viaSso === 0) throw new Error('Local passwords are off in this organisation');
      }
      const cap = this.now().getTime() + policy.sessionMaxMinutes * 60_000;
      if (cap < expiresAt.getTime()) expiresAt = new Date(cap);
    }
    await this.db.userSession.update({
      where: { id: sessionId },
      data: { organizationId: orgId, expiresAt },
    });
  }

  /**
   * Slides `last_seen_at`, at most once a minute. Awaited, so the next request sees the new value;
   * a failed write is only logged (the session stays valid until its old idle limit).
   */
  private async touch(row: any, now: number): Promise<void> {
    if (now - row.lastSeenAt.getTime() < TOUCH_INTERVAL_MS) return;
    try {
      await this.db.userSession.updateMany({
        where: { id: row.id, lastSeenAt: { lt: new Date(now) } },
        data: { lastSeenAt: new Date(now) },
      });
    } catch (err) {
      log.warn(`Could not record use of a session: ${(err as Error).message}`);
    }
  }
}
