import { createLogger } from '@xenon-device-management/core';
import { audited, type AuditEventInput, type AuditSink } from '../audit/AuditService';
import { currentAuditContext, type AuditActor } from '../audit/context';
import {
  isSsoManaged,
  passwordUsable,
  passwordsOff,
  revokePasswordSessionsInOrg,
  ssoPolicyOf,
  usableBreakGlassWhere,
} from '../sso/localPasswords';
import { DEFAULT_ORG_ID, can, type Principal } from './principal';
import { checkPasswordPolicy, hashPassword, normalizeEmail, verifyPassword } from './passwords';

/** Roles a membership or service account can hold; platform admin is a user flag instead. */
export const MEMBERSHIP_ROLES = ['org_admin', 'engineer', 'viewer'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

const log = createLogger('UserService');

/** The longest address a user may have (RFC 5321's path limit). */
const EMAIL_MAX = 320;

/** Why a user's existing sign-ins are being ended; decides which live connections survive. */
export type RevokeReason = 'password' | 'role' | 'membership' | 'status' | 'mfa';

export interface RevokeOptions {
  /** A session to keep: the one that made the change (a password change by its own user). */
  exceptSessionId?: string;
}

export interface UserServiceOptions {
  /**
   * Called after anything that should end the user's existing sign-ins: a role change, a removed
   * membership, a status change or a new password. Session revocation hooks in here. The change is
   * already committed when it runs, so a failure is logged and never thrown to the caller.
   */
  onRevoke?: (userId: string, reason: RevokeReason, opts?: RevokeOptions) => Promise<void>;
  /**
   * Called after sign-in sessions were ended by id (break-glass withdrawn while local passwords
   * are off), once that committed; the Hub closes their live event streams at once.
   */
  onSessionsRevoked?: (sessionIds: string[]) => void;
  /**
   * Called after a service account was disabled or its role changed; the Hub closes its live
   * event streams at once (they reopen with the new role, if it still may).
   */
  onServiceAccountChanged?: (
    orgId: string,
    serviceAccountId: string,
    how: 'removed' | 'role',
  ) => void;
  /** Where membership, service-account, password and sign-in changes are audited. */
  audit?: AuditSink;
}

function assertRole(role: string): asserts role is MembershipRole {
  if (!(MEMBERSHIP_ROLES as readonly string[]).includes(role)) {
    throw new Error(`Invalid role "${role}": use ${MEMBERSHIP_ROLES.join(', ')}`);
  }
}

/** A change that would leave an organisation without an org admin, or the Hub without an active
 * platform admin. The routes answer 409 with the message. */
export class LastAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LastAdminError';
  }
}

export const LAST_ORG_ADMIN = 'organization needs at least one org admin';
export const LAST_PLATFORM_ADMIN = 'the Hub needs at least one active platform admin';
export const LAST_BREAK_GLASS =
  'organization needs at least one break-glass admin while local passwords are off';

/** A change refused for what it would do to the person, not for the organisation's admins. */
export class BreakGlassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BreakGlassError';
  }
}

/*
 * Lock order, the same in every path so no two transactions wait on each other in a cycle:
 *   1. the platform-admin advisory lock (setStatus disable, setPlatformAdmin only);
 *   2. the user row being changed (FOR UPDATE: it also waits out a concurrent membership insert,
 *      whose foreign key takes KEY SHARE on that row);
 *   3. organisation rows, in id order.
 * Everything that decides is read after the locks it depends on are held (READ COMMITTED: each
 * statement sees what committed before it started).
 */

/** Advisory lock key serialising every change to who is an active platform admin. */
export const PLATFORM_ADMIN_LOCK_KEY = 7243100516;

async function lockPlatformAdmins(tx: any): Promise<void> {
  await tx.$queryRawUnsafe(
    `SELECT pg_advisory_xact_lock(${PLATFORM_ADMIN_LOCK_KEY})::text AS locked`,
  );
}

async function lockUser(tx: any, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
}

/**
 * Takes the organisation's row lock for the rest of the transaction, so every change to its
 * org admins is serialised: the count read after it cannot be overtaken by a concurrent demotion.
 */
async function lockOrganization(tx: any, orgId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
}

/**
 * With a membership ended (on the members page or by SSO), takes the user off the organisation's
 * device pools (ADR-0020) and teams (ADR-0038) in the same transaction, so joining again grants
 * neither.
 */
export async function leaveOrganizationGroups(
  tx: any,
  orgId: string,
  userId: string,
): Promise<void> {
  await tx.devicePoolMember.deleteMany({
    where: { actorType: 'user', actorId: userId, pool: { organizationId: orgId } },
  });
  await tx.teamMember.deleteMany({
    where: { actorType: 'user', actorId: userId, team: { organizationId: orgId } },
  });
}

/** Refuses unless the organisation keeps an active org admin other than `userId`. */
async function assertAnotherOrgAdmin(tx: any, orgId: string, userId: string): Promise<void> {
  const others = await tx.membership.count({
    where: {
      organizationId: orgId,
      role: 'org_admin',
      userId: { not: userId },
      user: { status: 'active' },
    },
  });
  if (others === 0) throw new LastAdminError(LAST_ORG_ADMIN);
}

/**
 * Refuses (LastAdminError) when `userId` is a usable break-glass admin of `orgId` (an active org
 * admin with a password, flagged) and is the last one while the organisation has local passwords
 * off: nobody could then sign in if Entra fails. The caller holds the organisation's lock, the one
 * `SsoConfigService` takes before turning local passwords off.
 */
async function assertBreakGlassRemains(tx: any, orgId: string, userId: string): Promise<void> {
  if (!passwordsOff(await ssoPolicyOf(tx, orgId))) return;
  const self = await tx.membership.count({ where: { ...usableBreakGlassWhere(orgId), userId } });
  if (self === 0) return;
  const others = await tx.membership.count({ where: usableBreakGlassWhere(orgId, userId) });
  if (others === 0) throw new LastAdminError(LAST_BREAK_GLASS);
}

/**
 * Before disabling `userId`, whose row the caller has locked: locks every organisation they
 * administer (in id order) and refuses when one of them would keep no active org admin. The list
 * is read after the user lock, so a promotion (which locks the same user row first) either
 * committed before and is in it, or waits until this transaction ends.
 */
async function assertOrgsKeepAnAdmin(tx: any, userId: string): Promise<void> {
  const administered = await tx.membership.findMany({
    where: { userId, role: 'org_admin' },
    select: { organizationId: true },
    orderBy: { organizationId: 'asc' },
  });
  for (const { organizationId } of administered) {
    await lockOrganization(tx, organizationId);
    // Re-read under the lock: a concurrent change may have demoted this user meanwhile.
    const still = await tx.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
    });
    if (still?.role === 'org_admin') {
      await assertAnotherOrgAdmin(tx, organizationId, userId);
      // A break-glass admin is an org admin, so every organisation it could leave is locked here.
      if (still.breakGlass) await assertBreakGlassRemains(tx, organizationId, userId);
    }
  }
}

/**
 * Refuses when `userId` is an active platform admin and no other active one exists. The caller
 * holds the platform-admin advisory lock, so the count cannot be overtaken by a concurrent change.
 */
async function assertAnotherPlatformAdmin(tx: any, userId: string): Promise<void> {
  const target = await tx.user.findUnique({ where: { id: userId } });
  if (!target || !target.platformAdmin || target.status !== 'active') return;
  const others = await tx.user.count({
    where: { platformAdmin: true, status: 'active', id: { not: userId } },
  });
  if (others === 0) throw new LastAdminError(LAST_PLATFORM_ADMIN);
}

/**
 * The user as the actor when nobody signed in is acting: a one-time link (invite, reset) is
 * redeemed by its own user. Otherwise undefined, so the request's actor is recorded.
 */
function selfWhenAnonymous(userId: string): AuditActor | undefined {
  const actor = currentAuditContext()?.actor;
  return !actor || actor.type === 'anonymous' ? { type: 'user', id: userId } : undefined;
}

function isUniqueViolation(err: any): boolean {
  return err?.code === 'P2002';
}

/** Users, their memberships and service accounts. Emails are folded to lowercase on every path. */
export class UserService {
  private readonly onRevoke: NonNullable<UserServiceOptions['onRevoke']>;
  private readonly audit?: AuditSink;

  constructor(
    private readonly db: any,
    private readonly options: UserServiceOptions = {},
  ) {
    this.onRevoke = options.onRevoke ?? (async () => undefined);
    this.audit = options.audit;
  }

  /** Runs a close-connections hook after a committed change: logged, never thrown. */
  private notify(what: string, hook: () => void): void {
    try {
      hook();
    } catch (err) {
      log.error(`Closing the connections of ${what} failed: ${(err as Error)?.message}`);
    }
  }

  /**
   * Records a change to a user that no one organisation owns (a password, a failed sign-in) in
   * every organisation the user belongs to, so each one's admins see it.
   */
  async recordForUser(userId: string, event: Omit<AuditEventInput, 'orgId'>) {
    if (!this.audit) return;
    try {
      const memberships = await this.db.membership.findMany({ where: { userId } });
      const orgs: string[] = memberships.map((m: any) => m.organizationId);
      if (orgs.length === 0) {
        const user = await this.db.user.findUnique({ where: { id: userId } });
        // A platform admin without memberships works in the default organisation.
        if (user?.platformAdmin) orgs.push(DEFAULT_ORG_ID);
      }
      for (const orgId of orgs) await this.audit.record({ ...event, orgId });
    } catch (err) {
      log.error(`Audit ${event.action} for a user not written: ${(err as Error)?.message}`);
    }
  }

  /**
   * The active user with this email and password, or null. Always does the same scrypt work
   * (against `dummyHash()` for an unknown email or an account without a password). A failure for an
   * existing account is audited; one for an unknown email is not (ADR-0014).
   */
  async verifyCredentials(
    email: string,
    password: string,
    dummyHash: () => Promise<string>,
  ): Promise<any | null> {
    const user = await this.findByEmail(email);
    const hash: string = user?.passwordHash ?? (await dummyHash());
    const matches = await verifyPassword(password, hash);
    if (user && user.passwordHash && user.status === 'active' && matches) return user;
    if (user) {
      const reason = !user.passwordHash
        ? 'account has no password'
        : user.status !== 'active'
          ? 'account disabled'
          : 'wrong password';
      // Not awaited: a known account must not answer slower than an unknown email (ADR-0011).
      void this.recordForUser(user.id, {
        action: 'auth.sign_in',
        target: { type: 'user', id: user.id },
        outcome: 'failure',
        reason,
      });
    }
    return null;
  }

  /**
   * Ends the user's browser sign-ins (and their live connections) after a change made elsewhere:
   * a second factor reset by an admin (`mfa`). Keys keep working.
   */
  endSignIns(userId: string, reason: 'mfa', opts?: RevokeOptions): Promise<void> {
    return this.revoke(userId, reason, opts);
  }

  private async revoke(userId: string, reason: RevokeReason, opts?: RevokeOptions): Promise<void> {
    try {
      await this.onRevoke(userId, reason, opts);
    } catch (err) {
      // The database change is committed; the caller must not see it as failed.
      log.error(
        `Revoking the sign-ins of user ${userId} (${reason}) failed: ${(err as Error)?.message}`,
      );
    }
  }

  async createUser(input: {
    email: string;
    name?: string;
    password?: string;
    platformAdmin?: boolean;
  }) {
    const email = normalizeEmail(input.email);
    if (!email || !email.includes('@')) throw new Error('A valid email address is required');
    let passwordHash: string | null = null;
    if (input.password !== undefined) {
      const problem = checkPasswordPolicy(input.password);
      if (problem) throw new Error(problem);
      passwordHash = await hashPassword(input.password);
    }
    if (await this.db.user.findUnique({ where: { email } })) {
      throw new Error(`A user with email ${email} already exists`);
    }
    try {
      return await this.db.user.create({
        data: {
          email,
          name: input.name?.trim() || email.split('@')[0],
          passwordHash,
          platformAdmin: input.platformAdmin === true,
          ...(passwordHash ? { passwordChangedAt: new Date() } : {}),
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new Error(`A user with email ${email} already exists`);
      throw err;
    }
  }

  async findByEmail(email: string) {
    return (await this.db.user.findUnique({ where: { email: normalizeEmail(email) } })) ?? null;
  }

  /**
   * Gives a local account another address (`xenon-hub admin set-email`): the way out when an
   * Entra sign-in is denied `email_taken` because a local account holds the address Entra names.
   * Refuses an address another account holds and a user Entra manages (their address comes from
   * the first sign-in and is not Xenon's to change). Audited in each of the user's organisations.
   */
  async setEmail(userId: string, newEmail: string): Promise<string> {
    const email = normalizeEmail(typeof newEmail === 'string' ? newEmail : '');
    if (email.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error('A valid email address is required');
    }
    let from = '';
    try {
      await this.db.$transaction(async (tx: any) => {
        await lockUser(tx, userId);
        const user = await tx.user.findUnique({ where: { id: userId } });
        if (!user) throw new Error('No such user');
        if (await isSsoManaged(tx, userId)) {
          throw new Error(
            'This user signs in with Entra: their address comes from Entra and is not changed here',
          );
        }
        from = user.email;
        if (from === email) return;
        if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
          throw new Error(`Another account already uses ${email}`);
        }
        await tx.user.update({ where: { id: userId }, data: { email } });
        // Reset and invite links were emailed to the old address and belong to the user, not the
        // address: whoever still reads that mailbox must not be able to use them now.
        await tx.userToken.deleteMany({ where: { userId, usedAt: null } });
      });
    } catch (err) {
      // Taken by a concurrent change after the check.
      if (isUniqueViolation(err)) throw new Error(`Another account already uses ${email}`);
      throw err;
    }
    if (from !== email) {
      await this.recordForUser(userId, {
        action: 'user.email_change',
        target: { type: 'user', id: userId },
        // Addresses are personal data the audit trail does not need: the change is enough.
        outcome: 'success',
      });
    }
    return email;
  }

  /**
   * Sets a new password. Every sign-in session created before the change is refused from then on
   * (`UserSessionService.verify` compares it with `passwordChangedAt`), so the other sessions end
   * even if the revocation hook fails. `opts.exceptSessionId`, the session making the change, is
   * re-stamped in the same transaction and stays valid.
   */
  async setPassword(
    userId: string,
    password: string,
    opts?: RevokeOptions,
    /** For the audit trail: a change by the user, or a reset through a one-time link or the CLI. */
    how: 'change' | 'reset' = opts?.exceptSessionId ? 'change' : 'reset',
  ): Promise<void> {
    const problem = checkPasswordPolicy(password);
    if (problem) throw new Error(problem);
    const passwordHash = await hashPassword(password);
    const changedAt = new Date();
    await this.db.$transaction(async (tx: any) => {
      await tx.user.update({
        where: { id: userId },
        data: { passwordHash, passwordChangedAt: changedAt },
      });
      if (opts?.exceptSessionId) {
        await tx.userSession.updateMany({
          where: { id: opts.exceptSessionId, userId, revokedAt: null },
          data: { createdAt: changedAt },
        });
      }
    });
    await this.recordForUser(userId, {
      action: how === 'change' ? 'auth.password_change' : 'auth.password_reset',
      target: { type: 'user', id: userId },
      actor: selfWhenAnonymous(userId),
    });
    await this.revoke(userId, 'password', opts);
  }

  /**
   * Sets the password only if the account has none yet (one conditional UPDATE), so two callers
   * racing to claim a passwordless account cannot both win. False when it already had one.
   * Nothing is revoked: an account without a password has no sign-ins.
   */
  async setInitialPassword(userId: string, password: string): Promise<boolean> {
    const problem = checkPasswordPolicy(password);
    if (problem) throw new Error(problem);
    const passwordHash = await hashPassword(password);
    const { count } = await this.db.user.updateMany({
      where: { id: userId, passwordHash: null },
      data: { passwordHash, passwordChangedAt: new Date() },
    });
    return count === 1;
  }

  async addMembership(userId: string, orgId: string, role: MembershipRole) {
    assertRole(role);
    let membership;
    try {
      membership = await this.db.membership.create({
        data: { userId, organizationId: orgId, role },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new Error('User is already a member of this organisation');
      throw err;
    }
    await this.audit?.record({
      orgId,
      action: 'member.join',
      target: { type: 'user', id: userId },
      actor: selfWhenAnonymous(userId),
      detail: { role },
    });
    return membership;
  }

  /**
   * Flags or unflags the member as break-glass in `orgId`: an account that keeps signing in with
   * its local password when the organisation's SSO turns local passwords off. Org admins only, and
   * never through SSO. Setting it needs an active member with a local password (BreakGlassError);
   * clearing it refuses (LastAdminError) to leave no break-glass admin while local passwords are
   * off, and ends the member's password sessions there.
   */
  async setBreakGlass(
    orgId: string,
    userId: string,
    value: boolean,
    actor: Principal,
  ): Promise<void> {
    if (typeof value !== 'boolean') throw new Error('value must be true or false');
    if (actor.orgId !== orgId || !can(actor, 'members:manage')) {
      throw new BreakGlassError('Only an org admin of the organisation can change break-glass');
    }
    let revoked: string[] = [];
    await audited(
      this.audit,
      {
        orgId,
        action: 'member.break_glass',
        target: { type: 'user', id: userId },
        detail: { value },
      },
      () =>
        this.db.$transaction(async (tx: any) => {
          await lockUser(tx, userId);
          await lockOrganization(tx, orgId);
          const key = { userId_organizationId: { userId, organizationId: orgId } };
          const member = await tx.membership.findUnique({ where: key });
          if (!member) throw new Error('User is not a member of this organisation');
          if (value) {
            const user = await tx.user.findUnique({ where: { id: userId } });
            if (
              user?.status !== 'active' ||
              !user.passwordHash ||
              (await isSsoManaged(tx, userId))
            ) {
              throw new BreakGlassError('Break-glass needs an active member with a local password');
            }
          } else if (member.breakGlass) {
            await assertBreakGlassRemains(tx, orgId, userId);
          }
          await tx.membership.update({ where: key, data: { breakGlass: value } });
          if (!value && passwordsOff(await ssoPolicyOf(tx, orgId))) {
            revoked = await revokePasswordSessionsInOrg(tx, orgId, new Date(), userId);
          }
        }),
    );
    if (revoked.length > 0) {
      this.notify(`user ${userId}`, () => this.options.onSessionsRevoked?.(revoked));
    }
  }

  /**
   * The organisations among `orgs` (the user's) a password sign-in may enter, and those of them it
   * enters only as break-glass (each such sign-in is audited, `recordBreakGlassSignIn`).
   */
  async passwordOrganizations<T extends { id: string }>(
    userId: string,
    orgs: T[],
  ): Promise<{ allowed: T[]; breakGlassIn: string[] }> {
    const allowed: T[] = [];
    const breakGlassIn: string[] = [];
    for (const org of orgs) {
      if (!passwordsOff(await ssoPolicyOf(this.db, org.id))) {
        allowed.push(org);
        continue;
      }
      const m = await this.db.membership.findUnique({
        where: { userId_organizationId: { userId, organizationId: org.id } },
        select: { breakGlass: true },
      });
      if (m?.breakGlass) {
        allowed.push(org);
        breakGlassIn.push(org.id);
      }
    }
    return { allowed, breakGlassIn };
  }

  /** Audits a password sign-in that local passwords being off let through only as break-glass. */
  async recordBreakGlassSignIn(userId: string, orgIds: string[], ip?: string): Promise<void> {
    for (const orgId of orgIds) {
      await this.audit?.record({
        orgId,
        action: 'auth.sso.break_glass_login',
        actor: { type: 'user', id: userId },
        target: { type: 'user', id: userId },
        ...(ip ? { ip } : {}),
      });
    }
  }

  /** A right password refused because none of the user's organisations allows local passwords. */
  recordLocalPasswordsOff(userId: string): void {
    // Not awaited: the answer must not come later than a wrong password's.
    void this.recordForUser(userId, {
      action: 'auth.sign_in',
      target: { type: 'user', id: userId },
      outcome: 'failure',
      reason: 'local passwords are off',
    });
  }

  /** Whether a password may be set for the user (`sso/localPasswords.ts`). */
  passwordUsable(userId: string): Promise<boolean> {
    return passwordUsable(this.db, userId);
  }

  /** Refuses (LastAdminError) to demote the organisation's last org admin. */
  async changeRole(orgId: string, userId: string, role: MembershipRole): Promise<void> {
    assertRole(role);
    let from: string | undefined;
    const event: AuditEventInput = {
      orgId,
      action: 'member.role_change',
      target: { type: 'user', id: userId },
      detail: { role },
    };
    await audited(
      this.audit,
      event,
      () =>
        this.db.$transaction(async (tx: any) => {
          await lockUser(tx, userId);
          await lockOrganization(tx, orgId);
          const member = await tx.membership.findUnique({
            where: { userId_organizationId: { userId, organizationId: orgId } },
          });
          if (!member) throw new Error('User is not a member of this organisation');
          from = member.role;
          if (member.role === 'org_admin' && role !== 'org_admin') {
            await assertAnotherOrgAdmin(tx, orgId, userId);
            await assertBreakGlassRemains(tx, orgId, userId);
          }
          await tx.membership.update({
            where: { userId_organizationId: { userId, organizationId: orgId } },
            data: { role },
          });
        }),
      () => ({ detail: { role, from: from ?? null } }),
    );
    await this.revoke(userId, 'role');
  }

  /** Refuses (LastAdminError) to remove the organisation's last org admin. */
  async removeMembership(orgId: string, userId: string): Promise<void> {
    const event: AuditEventInput = {
      orgId,
      action: 'member.remove',
      target: { type: 'user', id: userId },
    };
    await audited(this.audit, event, () =>
      this.db.$transaction(async (tx: any) => {
        await lockUser(tx, userId);
        await lockOrganization(tx, orgId);
        const member = await tx.membership.findUnique({
          where: { userId_organizationId: { userId, organizationId: orgId } },
        });
        if (!member) throw new Error('User is not a member of this organisation');
        if (member.role === 'org_admin') {
          await assertAnotherOrgAdmin(tx, orgId, userId);
          await assertBreakGlassRemains(tx, orgId, userId);
        }
        await tx.membership.delete({
          where: { userId_organizationId: { userId, organizationId: orgId } },
        });
        await leaveOrganizationGroups(tx, orgId, userId);
      }),
    );
    await this.revoke(userId, 'membership');
  }

  /**
   * Refuses (LastAdminError) to disable the last active platform admin, or the last active org
   * admin of any organisation the user administers.
   */
  async setStatus(userId: string, status: 'active' | 'disabled'): Promise<void> {
    if (status !== 'active' && status !== 'disabled') {
      throw new Error(`Invalid status "${status}": use active or disabled`);
    }
    await this.db.$transaction(async (tx: any) => {
      if (status === 'disabled') {
        // The lock order above: platform admins, this user, then their organisations.
        await lockPlatformAdmins(tx);
        await lockUser(tx, userId);
        await assertOrgsKeepAnAdmin(tx, userId);
        await assertAnotherPlatformAdmin(tx, userId);
      }
      await tx.user.update({ where: { id: userId }, data: { status } });
    });
    await this.revoke(userId, 'status');
  }

  /**
   * Grants or withdraws the platform admin flag; refuses (LastAdminError) to withdraw it from the
   * last active platform admin. Withdrawing ends the user's sign-ins (their rights shrink).
   */
  async setPlatformAdmin(userId: string, platformAdmin: boolean): Promise<void> {
    await this.db.$transaction(async (tx: any) => {
      await lockPlatformAdmins(tx);
      await lockUser(tx, userId);
      if (!platformAdmin) await assertAnotherPlatformAdmin(tx, userId);
      await tx.user.update({ where: { id: userId }, data: { platformAdmin } });
    });
    if (!platformAdmin) await this.revoke(userId, 'role');
  }

  async createServiceAccount(orgId: string, name: string, role: MembershipRole, createdBy: string) {
    assertRole(role);
    const account = await this.db.serviceAccount.create({
      data: { organizationId: orgId, name, role, createdBy },
    });
    await this.audit?.record({
      orgId,
      action: 'service_account.create',
      target: { type: 'service_account', id: account.id },
      detail: { name, role },
    });
    return account;
  }

  async listServiceAccounts(orgId: string) {
    return this.db.serviceAccount.findMany({
      where: { organizationId: orgId },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Changes a service account's role or disables / re-enables it. Null when no such account exists
   * in `orgId`. Its keys pick the change up on their next request (they are verified every time).
   */
  async updateServiceAccount(
    orgId: string,
    id: string,
    change: { role?: MembershipRole; disabled?: boolean },
  ) {
    if (change.role !== undefined) assertRole(change.role);
    const data: Record<string, unknown> = {};
    if (change.role !== undefined) data.role = change.role;
    if (change.disabled !== undefined) data.disabledAt = change.disabled ? new Date() : null;
    const { count } = await this.db.serviceAccount.updateMany({
      where: { id, organizationId: orgId },
      data,
    });
    await this.audit?.record({
      orgId,
      action: 'service_account.update',
      target: { type: 'service_account', id },
      detail: { role: change.role ?? null, disabled: change.disabled ?? null },
      ...(count === 0 ? { outcome: 'failure' as const, reason: 'no such service account' } : {}),
    });
    if (count === 0) return null;
    if (change.disabled === true || change.role !== undefined) {
      const how = change.disabled === true ? 'removed' : 'role';
      this.notify(`service account ${id}`, () =>
        this.options.onServiceAccountChanged?.(orgId, id, how),
      );
    }
    return this.db.serviceAccount.findUnique({ where: { id } });
  }

  /**
   * Whether an admin could sign in: an active user with a password who is a platform admin or an
   * org admin somewhere, or an active org admin who signs in with Entra (an identity of the tenant
   * of an organisation whose SSO is on, and an org admin membership in that same organisation).
   * Without the second, an organisation run by SSO admins alone would reopen dev mode at the next
   * restart and refuse to start in production.
   */
  async hasUsableAdminUser(): Promise<boolean> {
    const found = await this.db.user.findFirst({
      where: {
        status: 'active',
        passwordHash: { not: null },
        OR: [{ platformAdmin: true }, { memberships: { some: { role: 'org_admin' } } }],
      },
      select: { id: true },
    });
    if (found !== null && found !== undefined) return true;
    // One organisation for all three, so raw SQL: relation filters cannot tie them together.
    const rows: unknown[] = await this.db.$queryRaw`
      SELECT 1 AS found
      FROM users u
      JOIN memberships m ON m.user_id = u.id AND m.role = 'org_admin'
      JOIN sso_configs c ON c.organization_id = m.organization_id AND c.enabled
      JOIN user_identities i ON i.user_id = u.id AND i.tenant_id = c.tenant_id
      WHERE u.status = 'active'
      LIMIT 1`;
    return rows.length > 0;
  }
}
