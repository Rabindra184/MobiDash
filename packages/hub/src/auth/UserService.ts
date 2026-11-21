import { createLogger } from '@xenon/core';
import { checkPasswordPolicy, hashPassword, normalizeEmail } from './passwords';

/** Roles a membership or service account can hold; platform admin is a user flag instead. */
export const MEMBERSHIP_ROLES = ['org_admin', 'engineer', 'viewer'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

const log = createLogger('UserService');

/** Why a user's existing sign-ins are being ended; decides which live connections survive. */
export type RevokeReason = 'password' | 'role' | 'membership' | 'status';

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
}

function assertRole(role: string): asserts role is MembershipRole {
  if (!(MEMBERSHIP_ROLES as readonly string[]).includes(role)) {
    throw new Error(`Invalid role "${role}": use ${MEMBERSHIP_ROLES.join(', ')}`);
  }
}

function isUniqueViolation(err: any): boolean {
  return err?.code === 'P2002';
}

/** Users, their memberships and service accounts. Emails are folded to lowercase on every path. */
export class UserService {
  private readonly onRevoke: NonNullable<UserServiceOptions['onRevoke']>;

  constructor(
    private readonly db: any,
    options: UserServiceOptions = {},
  ) {
    this.onRevoke = options.onRevoke ?? (async () => undefined);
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

  async setPassword(userId: string, password: string, opts?: RevokeOptions): Promise<void> {
    const problem = checkPasswordPolicy(password);
    if (problem) throw new Error(problem);
    const passwordHash = await hashPassword(password);
    await this.db.user.update({
      where: { id: userId },
      data: { passwordHash, passwordChangedAt: new Date() },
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
    try {
      return await this.db.membership.create({
        data: { userId, organizationId: orgId, role },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new Error('User is already a member of this organisation');
      throw err;
    }
  }

  async changeRole(orgId: string, userId: string, role: MembershipRole): Promise<void> {
    assertRole(role);
    const result = await this.db.membership.updateMany({
      where: { userId, organizationId: orgId },
      data: { role },
    });
    if (result.count === 0) throw new Error('User is not a member of this organisation');
    await this.revoke(userId, 'role');
  }

  async removeMembership(orgId: string, userId: string): Promise<void> {
    const result = await this.db.membership.deleteMany({
      where: { userId, organizationId: orgId },
    });
    if (result.count === 0) throw new Error('User is not a member of this organisation');
    await this.revoke(userId, 'membership');
  }

  async setStatus(userId: string, status: 'active' | 'disabled'): Promise<void> {
    if (status !== 'active' && status !== 'disabled') {
      throw new Error(`Invalid status "${status}": use active or disabled`);
    }
    await this.db.user.update({ where: { id: userId }, data: { status } });
    await this.revoke(userId, 'status');
  }

  async createServiceAccount(orgId: string, name: string, role: MembershipRole, createdBy: string) {
    assertRole(role);
    return this.db.serviceAccount.create({
      data: { organizationId: orgId, name, role, createdBy },
    });
  }

  /** Whether an active user with a password is a platform admin or an org admin somewhere. */
  async hasUsableAdminUser(): Promise<boolean> {
    const found = await this.db.user.findFirst({
      where: {
        status: 'active',
        passwordHash: { not: null },
        OR: [{ platformAdmin: true }, { memberships: { some: { role: 'org_admin' } } }],
      },
      select: { id: true },
    });
    return found !== null && found !== undefined;
  }
}
