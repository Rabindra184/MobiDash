import type { AuditSink } from '../audit/AuditService';
import type { Principal } from './principal';
import { isSsoSessionIn } from './UserSessionService';
import { matcherOf, parseAllowlist, type AllowlistEntry, type IpPolicy } from './ipAllowlist';

/**
 * An organisation's sign-in rules (`org_security_settings`): whether local password sign-in needs
 * a second factor (ADR-0052), and the addresses its principals may act from (ADR-0053). One row
 * per organisation, absent until first saved (everything off).
 */

export interface SecuritySettingsView {
  mfaRequired: boolean;
  /** False when the Hub has no `XENON_SECRETS_KEY`: MFA cannot be required (or enrolled). */
  mfaAvailable: boolean;
  ipAllowlistEnabled: boolean;
  ipAllowlist: AllowlistEntry[];
  updatedAt: string | null;
}

export class SecuritySettingsError extends Error {
  constructor(
    readonly status: 400 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SecuritySettingsOptions {
  audit?: AuditSink;
  /** Told the sessions a rule change ended, once committed; the Hub closes their live streams. */
  onSessionsRevoked?: (ids: string[]) => void;
  now?: () => Date;
  /** Forgotten for the organisation on every save, so this Hub applies a new list at once. */
  ipPolicy?: IpPolicy;
}

export class SecuritySettingsService {
  private readonly now: () => Date;

  constructor(
    private readonly db: any,
    private readonly mfaAvailable: () => boolean,
    private readonly options: SecuritySettingsOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async get(orgId: string): Promise<SecuritySettingsView> {
    const row = await this.db.orgSecuritySettings.findUnique({ where: { organizationId: orgId } });
    return {
      mfaRequired: row?.mfaRequired === true,
      mfaAvailable: this.mfaAvailable(),
      ipAllowlistEnabled: row?.ipAllowlistEnabled === true,
      ipAllowlist: Array.isArray(row?.ipAllowlist) ? row.ipAllowlist : [],
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
    };
  }

  /**
   * Sets the IP allowlist and whether it is on (ADR-0053), each only when given. Refused: a list
   * that is on and empty (400), and, for anyone but the bootstrap key, a list that is on and does
   * not hold the caller's own address (409 `would_lock_out`: the next request would be refused).
   * Live connections from addresses the new list refuses end at their next re-check.
   */
  async setIpAllowlist(
    p: Principal,
    patch: { enabled?: unknown; entries?: unknown },
    callerAddress: string,
  ): Promise<SecuritySettingsView> {
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new SecuritySettingsError(400, 'invalid', 'ipAllowlistEnabled must be true or false');
    }
    let entries: AllowlistEntry[] | undefined;
    if (patch.entries !== undefined) {
      try {
        entries = parseAllowlist(patch.entries);
      } catch (err) {
        throw new SecuritySettingsError(400, 'invalid', (err as Error).message);
      }
    }
    const orgId = p.orgId;
    const before = await this.get(orgId);
    const enabled = (patch.enabled as boolean | undefined) ?? before.ipAllowlistEnabled;
    const list = entries ?? before.ipAllowlist;
    if (enabled && list.length === 0) {
      throw new SecuritySettingsError(400, 'empty_allowlist', 'An allowlist that is on needs an entry');
    }
    if (enabled && p.via !== 'bootstrap' && !matcherOf(list)(callerAddress)) {
      throw new SecuritySettingsError(
        409,
        'would_lock_out',
        `Your own address (${callerAddress || 'unknown'}) is not in the list: add it first`,
      );
    }
    await this.db.orgSecuritySettings.upsert({
      where: { organizationId: orgId },
      create: {
        organizationId: orgId,
        ipAllowlistEnabled: enabled,
        ipAllowlist: list as any,
        updatedBy: actorId(p),
      },
      update: { ipAllowlistEnabled: enabled, ipAllowlist: list as any, updatedBy: actorId(p) },
    });
    this.options.ipPolicy?.invalidate(orgId);
    const changed =
      enabled !== before.ipAllowlistEnabled ||
      JSON.stringify(list) !== JSON.stringify(before.ipAllowlist);
    if (changed) {
      await this.options.audit?.record({
        orgId,
        action: 'security.update',
        target: { type: 'organization', id: orgId },
        detail: { ipAllowlistEnabled: enabled, ipAllowlistEntries: list.length },
      });
    }
    return this.get(orgId);
  }

  /**
   * Turns the MFA rule on or off. Turning it on needs the Hub able to store factors, and, from a
   * browser session, that session to have passed a second factor itself (so an admin cannot lock
   * themselves into enrolling at their next sign-in by surprise). It ends, in the same transaction,
   * every live password session in the organisation that did not pass one: they sign in again and
   * enroll. SSO sessions are left alone (the identity provider's MFA applies to them).
   */
  async setMfaRequired(p: Principal, value: boolean): Promise<SecuritySettingsView> {
    if (typeof value !== 'boolean') {
      throw new SecuritySettingsError(400, 'invalid', 'mfaRequired must be true or false');
    }
    if (value && !this.mfaAvailable()) {
      throw new SecuritySettingsError(
        503,
        'mfa_unavailable',
        'Set XENON_SECRETS_KEY on the Hub before requiring two-step sign-in',
      );
    }
    if (value && p.via === 'cookie' && p.sessionId) {
      const own = await this.db.userSession.findUnique({
        where: { id: p.sessionId },
        select: { userId: true, mfaVerifiedAt: true, method: true },
      });
      if (own && !own.mfaVerifiedAt && !(await isSsoSessionIn(this.db, own, p.orgId))) {
        throw new SecuritySettingsError(
          409,
          'enroll_first',
          'Turn on two-step sign-in for your own account first',
        );
      }
    }
    const orgId = p.orgId;
    let revoked: string[] = [];
    let changed = false;
    await this.db.$transaction(async (tx: any) => {
      const before = await tx.orgSecuritySettings.findUnique({ where: { organizationId: orgId } });
      changed = (before?.mfaRequired === true) !== value;
      await tx.orgSecuritySettings.upsert({
        where: { organizationId: orgId },
        create: { organizationId: orgId, mfaRequired: value, updatedBy: actorId(p) },
        update: { mfaRequired: value, updatedBy: actorId(p) },
      });
      if (value) revoked = await revokeUnverifiedPasswordSessions(tx, orgId, this.now());
    });
    if (changed) {
      await this.options.audit?.record({
        orgId,
        action: 'security.update',
        target: { type: 'organization', id: orgId },
        detail: {
          mfaRequired: value,
          ...(revoked.length ? { sessionsEnded: revoked.length } : {}),
        },
      });
    }
    if (revoked.length > 0) {
      try {
        this.options.onSessionsRevoked?.(revoked);
      } catch {
        // Committed; their connections end at the next re-check instead.
      }
    }
    return this.get(orgId);
  }
}

const actorId = (p: Principal) => `${p.actor.type}:${p.actor.id}`;

/**
 * Ends the live sessions in `orgId` that came from a password (or an invitation) without a second
 * factor. Kept: SSO sign-ins of this organisation (recorded as SSO, or older and unrecorded, of a
 * user with an identity row here); an SSO session from another organisation's IdP is not. Returns
 * the ended sessions' ids.
 */
export async function revokeUnverifiedPasswordSessions(
  db: any,
  orgId: string,
  now: Date,
): Promise<string[]> {
  const rows: { id: string }[] = await db.$queryRaw`
    UPDATE user_sessions s SET revoked_at = (${now}::timestamptz AT TIME ZONE 'utc')
     WHERE s.organization_id = ${orgId}
       AND s.revoked_at IS NULL
       AND s.mfa_verified_at IS NULL
       AND NOT (COALESCE(s.method, 'sso') = 'sso' AND EXISTS (SELECT 1 FROM user_identities i
                        WHERE i.user_id = s.user_id AND i.organization_id = ${orgId}))
    RETURNING s.id`;
  return rows.map((r) => r.id);
}
