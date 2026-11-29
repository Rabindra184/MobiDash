/**
 * The local-password rule of an organisation with Entra sign-in
 * (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md, "Local passwords and
 * break-glass", builder-check answers 3 and 5).
 *
 * The rule is on while SSO is enabled and "local passwords allowed" is off. Then only a member
 * flagged break-glass there may sign in with a password, reset one or be sent a reset link. API
 * keys, service accounts and the bootstrap key never pass through here.
 *
 * Sessions carry no sign-in method, so "a password session" is told apart by the person: an
 * SSO-managed user (a `user_identities` row) never has a password, because no invitation, reset or
 * link can give them one, and a local user never has an identity row (release 1 has no link step).
 * A session in an organisation where its user has an identity row is therefore an SSO session.
 *
 * Kept free of the OIDC code so the auth core can import it without the lazily loaded SSO stack.
 */
import { DEFAULT_ORG_ID } from '../auth/principal';

export interface SsoPolicy {
  enabled: boolean;
  localPasswords: boolean;
  sessionMaxMinutes: number;
}

/** The organisation's SSO switches, or null when it has no SSO settings. */
export async function ssoPolicyOf(db: any, orgId: string): Promise<SsoPolicy | null> {
  return (
    (await db.ssoConfig.findUnique({
      where: { organizationId: orgId },
      select: { enabled: true, localPasswords: true, sessionMaxMinutes: true },
    })) ?? null
  );
}

/** Whether password sign-in is limited to break-glass members. */
export function passwordsOff(policy: SsoPolicy | null | undefined): boolean {
  return !!policy && policy.enabled === true && policy.localPasswords === false;
}

/**
 * Memberships that count as a break-glass admin able to sign in when SSO cannot: flagged, org
 * admin, an active user with a local password.
 */
export function usableBreakGlassWhere(orgId: string, exceptUserId?: string) {
  return {
    organizationId: orgId,
    breakGlass: true,
    role: 'org_admin',
    ...(exceptUserId ? { userId: { not: exceptUserId } } : {}),
    user: { status: 'active', passwordHash: { not: null } },
  };
}

/**
 * Whether `userId` may use a local password in `orgId`: always unless the rule is on there, and
 * then only as a break-glass member. A platform admin with no membership there is not break-glass.
 */
export async function localPasswordsAllowed(
  db: any,
  orgId: string,
  userId: string,
): Promise<boolean> {
  if (!passwordsOff(await ssoPolicyOf(db, orgId))) return true;
  const membership = await db.membership.findUnique({
    where: { userId_organizationId: { userId, organizationId: orgId } },
    select: { breakGlass: true },
  });
  return membership?.breakGlass === true;
}

/** Whether the user signs in through an identity provider somewhere (a `user_identities` row). */
export async function isSsoManaged(db: any, userId: string): Promise<boolean> {
  return (await db.userIdentity.count({ where: { userId } })) > 0;
}

/**
 * Whether a password may be set for the user (a reset): never for an SSO-managed user; otherwise
 * when at least one of their organisations lets them use it. A user with no membership is under no
 * organisation's rule, except a platform admin, who works in the default organisation.
 */
export async function passwordUsable(db: any, userId: string): Promise<boolean> {
  if (await isSsoManaged(db, userId)) return false;
  const memberships: Array<{ organizationId: string }> = await db.membership.findMany({
    where: { userId },
    select: { organizationId: true },
  });
  if (memberships.length === 0) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { platformAdmin: true },
    });
    return user?.platformAdmin ? localPasswordsAllowed(db, DEFAULT_ORG_ID, userId) : true;
  }
  for (const m of memberships) {
    if (await localPasswordsAllowed(db, m.organizationId, userId)) return true;
  }
  return false;
}

/**
 * Ends the live sessions in `orgId` that came from a password and belong to someone who is not
 * break-glass there (only `onlyUserId`'s, when given). The caller decides the rule is on. Returns
 * the ended sessions' ids, so the caller can close their live event streams once it commits
 * (`Revocation.forSessions`); sockets and stream viewers follow at their next re-check, which
 * verifies the session again.
 */
export async function revokePasswordSessionsInOrg(
  db: any,
  orgId: string,
  now: Date = new Date(),
  onlyUserId?: string,
): Promise<string[]> {
  // One statement, so exactly the sessions it ends are the ones named back. The column has no
  // zone and holds UTC (as Prisma writes it); a bound Date is a timestamptz, so convert it.
  const rows: { id: string }[] = await db.$queryRaw`
    UPDATE user_sessions s SET revoked_at = (${now}::timestamptz AT TIME ZONE 'utc')
     WHERE s.organization_id = ${orgId}
       AND s.revoked_at IS NULL
       AND (${onlyUserId ?? null}::text IS NULL OR s.user_id = ${onlyUserId ?? null})
       AND NOT EXISTS (SELECT 1 FROM user_identities i
                        WHERE i.user_id = s.user_id AND i.organization_id = ${orgId})
       AND NOT EXISTS (SELECT 1 FROM memberships m
                        WHERE m.user_id = s.user_id AND m.organization_id = ${orgId}
                          AND m.break_glass)
    RETURNING s.id`;
  return rows.map((r) => r.id);
}
