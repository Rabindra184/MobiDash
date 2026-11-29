import type { AuditSink } from '../audit/AuditService';
import type { Request } from 'express';
import { isSsoManaged, passwordUsable, passwordsOff, ssoPolicyOf } from '../sso/localPasswords';
import { normalizeEmail } from './passwords';
import { randomToken, sha256Hex } from './secrets';
import { MEMBERSHIP_ROLES, UserService, type MembershipRole } from './UserService';

export type UserTokenPurpose = 'invite' | 'password_reset';

/** Invite links last 7 days, reset links 1 hour; both work once. */
export const INVITE_TTL_MS = 7 * 24 * 3_600_000;
export const RESET_TTL_MS = 3_600_000;

export interface UserTokenRecord {
  id: string;
  userId: string;
  purpose: UserTokenPurpose;
  organizationId: string | null;
  role: string | null;
  expiresAt: Date;
  usedAt: Date | null;
}

/** A still-valid token with the user and organisation it names. */
export interface PeekedToken extends UserTokenRecord {
  user: { id: string; email: string; name: string; status: string; passwordHash: string | null };
  organization: { id: string; name: string } | null;
}

export interface UserTokenServiceOptions {
  /** XENON_PUBLIC_URL: the base of every link. Wins over a request's own origin. */
  publicUrl?: string;
  /** Used to create the user a new email is invited as; defaults to a plain UserService. */
  users?: UserService;
  now?: () => Date;
  /** Where invites are audited. */
  audit?: AuditSink;
}

export interface LinkOptions {
  /** Used when no publicUrl is configured: the origin the creating request came in on. */
  baseUrl?: string;
}

export interface LinkResult {
  url: string;
  expiresAt: Date;
}

/**
 * A link that cannot be made for this account. The message never says why: an SSO-managed user may
 * belong to another organisation, and that is not the inviter's to learn.
 */
export class LinkRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkRefusedError';
  }
}

export const INVITE_REFUSED = 'This address cannot be invited';

/**
 * The organisation signs people in through Entra only (SSO enabled, local passwords off): an
 * invitation could neither set a password nor be completed by SSO (the user row it makes would
 * hold the address against the person's Entra sign-in), so none is made. Access comes from an app
 * role in Entra instead.
 */
export class InviteSsoOnlyError extends Error {
  readonly code = 'sso_only';
  constructor() {
    super(
      'This organisation signs in through Microsoft Entra only: assign the person an app role ' +
        'in Entra instead of inviting them',
    );
    this.name = 'InviteSsoOnlyError';
  }
}
export const RESET_REFUSED = 'A password cannot be set for this account';

/** The origin a request arrived on (`trust proxy` decides whether X-Forwarded-* count). */
export function requestOrigin(req: Pick<Request, 'protocol' | 'get'>): string | undefined {
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : undefined;
}

/**
 * Single-use invitation and password-reset links. A token is 32 random bytes, handed out once
 * inside the URL and stored only as its SHA-256 hex.
 *
 * `user_tokens.user_id` is required, so an invite to an email with no account creates that user
 * up front: no password, no membership (never in an organisation that signs in through SSO only). Such a user cannot sign in (no password fails login with
 * the generic 401) and sees no organisation until the invite is accepted.
 */
export class UserTokenService {
  private readonly users: UserService;
  private readonly publicUrl?: string;
  private readonly now: () => Date;

  constructor(
    private readonly db: any,
    options: UserTokenServiceOptions = {},
  ) {
    this.users = options.users ?? new UserService(db);
    this.publicUrl = options.publicUrl;
    this.now = options.now ?? (() => new Date());
    this.audit = options.audit;
  }

  private readonly audit?: AuditSink;

  /**
   * An invite link for `email` into `orgId` with `role`. Earlier unused invites for the same
   * email and organisation stop working. `invitedBy` is the inviting user (for the caller's audit
   * trail; the token row does not keep it). Refused (InviteSsoOnlyError) before anything is
   * written when the organisation's SSO is enabled with local passwords off.
   */
  async createInvite(
    orgId: string,
    email: string,
    role: MembershipRole,
    _invitedBy: string,
    opts: LinkOptions = {},
  ): Promise<LinkResult> {
    if (!(MEMBERSHIP_ROLES as readonly string[]).includes(role)) {
      throw new Error(`Invalid role "${role}": use ${MEMBERSHIP_ROLES.join(', ')}`);
    }
    const base = this.base(opts);
    if (!(await this.db.organization.findUnique({ where: { id: orgId } }))) {
      throw new Error(`Organisation "${orgId}" does not exist`);
    }
    if (passwordsOff(await ssoPolicyOf(this.db, orgId))) throw new InviteSsoOnlyError();
    const address = normalizeEmail(email);
    let user = await this.users.findByEmail(address);
    // An SSO-managed user is someone's Entra account, possibly of another organisation (its email
    // came from that tenant's claims): an invitation must never attach to it.
    if (user && (await isSsoManaged(this.db, user.id))) throw new LinkRefusedError(INVITE_REFUSED);
    if (!user) {
      try {
        user = await this.users.createUser({ email: address });
      } catch (err) {
        // A concurrent invite for the same new email created it first.
        user = await this.users.findByEmail(address);
        if (!user) throw err;
      }
    }
    const member = await this.db.membership.findFirst({
      where: { userId: user.id, organizationId: orgId },
    });
    if (member) throw new Error('User is already a member of this organisation');
    await this.voidUnused(user.id, 'invite', orgId);
    const link = await this.issue(base, user.id, 'invite', INVITE_TTL_MS, {
      organizationId: orgId,
      role,
    });
    // The link is the credential: never recorded.
    await this.audit?.record({
      orgId,
      action: 'member.invite',
      target: { type: 'user', id: user.id },
      detail: { role },
    });
    return link;
  }

  /**
   * A password-reset link for the user. Earlier unused resets for them stop working. Refused
   * (LinkRefusedError) for an SSO-managed user and for one whose organisations all have local
   * passwords off (not break-glass in any).
   */
  async createReset(userId: string, opts: LinkOptions = {}): Promise<LinkResult> {
    const base = this.base(opts);
    if (!(await this.db.user.findUnique({ where: { id: userId } }))) {
      throw new Error('No such user');
    }
    if (!(await passwordUsable(this.db, userId))) throw new LinkRefusedError(RESET_REFUSED);
    await this.voidUnused(userId, 'password_reset');
    const link = await this.issue(base, userId, 'password_reset', RESET_TTL_MS, {});
    // Who handed out the link; the link itself is never recorded.
    await this.users.recordForUser(userId, {
      action: 'auth.reset_link',
      target: { type: 'user', id: userId },
    });
    return link;
  }

  /** The token's record and who it is for, if it is unused and unexpired; nothing is changed. */
  async peek(token: string, purpose?: UserTokenPurpose): Promise<PeekedToken | null> {
    if (!validShape(token)) return null;
    const row = await this.db.userToken.findFirst({
      where: {
        tokenHash: sha256Hex(token),
        usedAt: null,
        expiresAt: { gt: this.now() },
        ...(purpose ? { purpose } : {}),
      },
      include: { user: true, organization: true },
    });
    return row ?? null;
  }

  /**
   * Uses the token up. One conditional UPDATE decides, so of two simultaneous callers exactly one
   * gets the record and the other gets null. Null also for unknown, used, expired or wrong-purpose
   * tokens; nothing says which.
   */
  async consume(token: string, purpose: UserTokenPurpose): Promise<UserTokenRecord | null> {
    if (!validShape(token)) return null;
    const tokenHash = sha256Hex(token);
    const now = this.now();
    const { count } = await this.db.userToken.updateMany({
      where: { tokenHash, purpose, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (count !== 1) return null;
    return (await this.db.userToken.findUnique({ where: { tokenHash } })) ?? null;
  }

  private async voidUnused(
    userId: string,
    purpose: UserTokenPurpose,
    organizationId?: string,
  ): Promise<void> {
    await this.db.userToken.updateMany({
      where: { userId, purpose, usedAt: null, ...(organizationId ? { organizationId } : {}) },
      data: { usedAt: this.now() },
    });
  }

  private async issue(
    base: string,
    userId: string,
    purpose: UserTokenPurpose,
    ttlMs: number,
    extra: { organizationId?: string; role?: string },
  ): Promise<LinkResult> {
    const token = randomToken();
    const expiresAt = new Date(this.now().getTime() + ttlMs);
    await this.db.userToken.create({
      data: { userId, purpose, tokenHash: sha256Hex(token), expiresAt, ...extra },
    });
    const route = purpose === 'invite' ? 'invite' : 'reset';
    return { url: `${base}/xenon/#/${route}/${token}`, expiresAt };
  }

  private base(opts: LinkOptions): string {
    const raw = this.publicUrl || opts.baseUrl;
    if (!raw) {
      throw new Error(
        'XENON_PUBLIC_URL is not set and the request gave no origin to build links on',
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`XENON_PUBLIC_URL "${raw}" is not a URL`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`XENON_PUBLIC_URL "${raw}" must start with http:// or https://`);
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  }
}

function validShape(token: unknown): token is string {
  return typeof token === 'string' && token.length > 0 && token.length <= 128;
}
