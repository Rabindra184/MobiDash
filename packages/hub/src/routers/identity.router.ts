import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { ApiKeyExpiryError } from '../auth/ApiKeyService';
import type { ApiKeyService, Owner } from '../auth/ApiKeyService';
// Brings in the `req.principal` augmentation when this file is compiled on its own.
import type {} from '../auth/middleware';
import { requirePermission } from '../auth/middleware';
import {
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  can,
  type Permission,
  type Principal,
} from '../auth/principal';
import {
  BreakGlassError,
  LastAdminError,
  MEMBERSHIP_ROLES,
  type MembershipRole,
  type UserService,
} from '../auth/UserService';
import type { UserSessionService } from '../auth/UserSessionService';
import {
  InviteSsoOnlyError,
  LinkRefusedError,
  requestOrigin,
  type UserTokenService,
} from '../auth/UserTokenService';
import type { LinkMailer } from '../auth/LinkMailer';
import { organizationsOf } from './auth.router';
import type { MfaService } from '../auth/MfaService';
import { clientAddressOf, type IpPolicy } from '../auth/ipAllowlist';
import type { AuditSink } from '../audit/AuditService';

const log = createLogger('IdentityRouter');

export interface IdentityRouterDeps {
  db: any;
  sessions: UserSessionService;
  /** The Hub's user service, whose revocation hook ends live connections. */
  users: UserService;
  tokens: UserTokenService;
  keys: ApiKeyService;
  /** Emails invitation and reset links when configured, instead of handing them back. */
  mailer?: LinkMailer;
  /** Second factors (ADR-0052), for an admin's reset of a member's. */
  mfa?: MfaService;
  /** Where an admin's reset of a member's second factor is audited. */
  audit?: AuditSink;
  /** IP allowlists (ADR-0053): a session never switches into an organisation that refuses it. */
  ipPolicy?: IpPolicy;
}

function wrap(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err: Error) => {
      if (
        err instanceof LastAdminError ||
        err instanceof BreakGlassError ||
        err instanceof LinkRefusedError
      ) {
        if (!res.headersSent) res.status(409).json({ error: err.message });
        return;
      }
      // The route pattern only: never the body or the concrete path.
      log.error(`${req.method} ${req.baseUrl}${req.route?.path ?? ''} failed: ${err?.message}`);
      if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      else next(err);
    });
  };
}

const isRole = (role: unknown): role is MembershipRole =>
  typeof role === 'string' && (MEMBERSHIP_ROLES as readonly string[]).includes(role);

const NOT_A_MEMBER = /not a member/;

/**
 * Answers 403 and returns true when `role` grants a permission the grantor does not hold. The same
 * ceiling as key creation: inviting, re-roling a member and creating or re-roling a service account
 * can never hand out more than the caller (a narrowed key included) can do itself.
 */
function refuseRoleBeyondGrantor(p: Principal, role: MembershipRole, res: Response): boolean {
  if (ROLE_PERMISSIONS[role].every((perm) => can(p, perm))) return false;
  res.status(403).json({ error: 'A role cannot grant more than its grantor holds' });
  return true;
}

/**
 * Answers 403 and returns true when `held`, what the target holds, includes a permission the caller
 * does not hold. Removing, re-roling or resetting a member, re-roling or disabling a service account
 * and revoking someone else's key are acting on everything the target can do, so a narrowed key can
 * never do it to someone who holds more than the key.
 */
function refuseTargetBeyondCaller(
  p: Principal,
  held: Iterable<Permission>,
  res: Response,
  message = 'This member holds permissions the caller does not',
): boolean {
  for (const perm of held) {
    if (!can(p, perm)) {
      res.status(403).json({ error: message });
      return true;
    }
  }
  return false;
}

/** What the principal can actually do: its role's (or platform admin's) grants within its scopes. */
function effectivePermissions(p: Principal): Permission[] {
  return ALL_PERMISSIONS.filter((perm) => can(p, perm));
}

/** Validates requested key scopes: 'all' or a non-empty list of known permissions. */
function parseScopes(raw: unknown): Permission[] | 'all' | null {
  if (raw === 'all') return 'all';
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((s) => typeof s === 'string' && ALL_PERMISSIONS.includes(s as Permission))) {
    return null;
  }
  return [...new Set(raw as Permission[])];
}

/** Lowercase ASCII words joined by '-'; 'org' when nothing is left. */
function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'org';
}

const memberView = (m: any) => ({
  id: m.user.id,
  email: m.user.email,
  name: m.user.name,
  role: m.role,
  status: m.user.status,
  lastLoginAt: m.user.lastLoginAt ?? null,
  breakGlass: m.breakGlass === true,
});

/**
 * The identity management API, mounted at `/xenon/api/v1` behind `requireAuth` and `csrfGuard`:
 * `GET /me`, `POST /session/organization`, `/api-keys`, `/members`, `/service-accounts` and
 * `/organizations`. Anything of another organisation answers 404; a missing permission 403.
 */
export function makeIdentityRouter({
  db,
  sessions,
  users,
  tokens,
  keys,
  mailer,
  mfa,
  audit,
  ipPolicy,
}: IdentityRouterDeps): Router {
  const deps = { mailer };
  const router = Router();
  const membersManage = requirePermission('members:manage');

  /** The member's role in `orgId`, or null when they are not a member there. */
  async function memberRole(orgId: string, userId: string): Promise<MembershipRole | null> {
    const m = await db.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId: orgId } },
      select: { role: true },
    });
    return m ? (m.role as MembershipRole) : null;
  }
  const orgsManage = requirePermission('orgs:manage');

  /** The `/me` body for `p` (the organisation it acts in, its role and effective permissions). */
  async function describe(p: Principal) {
    const org = await db.organization.findUnique({ where: { id: p.orgId } });
    const body: Record<string, unknown> = {
      actor: p.actor,
      organization: org ? { id: org.id, name: org.name, slug: org.slug } : { id: p.orgId },
      role: p.role,
      permissions: effectivePermissions(p),
    };
    if (p.actor.type === 'user') {
      const user = await db.user.findUnique({ where: { id: p.actor.id } });
      if (user) {
        body.email = user.email;
        body.organizations = await organizationsOf(db, user);
      }
    }
    body.organizations ??= org ? [{ id: org.id, name: org.name, role: p.role }] : [];
    if (p.via === 'cookie' && p.sessionId) {
      const csrfToken = await sessions.csrfTokenFor(p.sessionId);
      if (csrfToken) body.csrfToken = csrfToken;
    }
    return body;
  }

  router.get(
    '/me',
    wrap(async (req, res) => {
      res.json(await describe(req.principal!));
    }),
  );

  router.post(
    '/session/organization',
    wrap(async (req, res) => {
      const p = req.principal!;
      if (p.via !== 'cookie' || !p.sessionId) {
        res.status(400).json({ error: 'Only a browser sign-in can switch organisation' });
        return;
      }
      const { orgId } = req.body ?? {};
      if (typeof orgId !== 'string' || !orgId) {
        res.status(400).json({ error: 'orgId is required' });
        return;
      }
      // Every later request would be refused, the switch back included (ADR-0053). Asked only for
      // an organisation the caller may enter, so a refusal says nothing about anyone else's.
      const mayEnter = p.platformAdmin || (await memberRole(orgId, p.actor.id)) !== null;
      if (mayEnter && ipPolicy && !(await ipPolicy.allows(orgId, clientAddressOf(req)))) {
        res.status(403).json({
          error: 'ip_not_allowed',
          message: 'That organisation does not allow requests from your network address',
        });
        return;
      }
      try {
        await sessions.selectOrganization(p.sessionId, orgId);
      } catch {
        // Not a member, unknown organisation: both look the same.
        res.status(404).json({ error: 'Organisation not found' });
        return;
      }
      const membership = await db.membership.findUnique({
        where: { userId_organizationId: { userId: p.actor.id, organizationId: orgId } },
      });
      const role = membership?.role ?? 'org_admin'; // a platform admin without a membership
      res.json(await describe({ ...p, orgId, role }));
    }),
  );

  // ── API keys ───
  const canManageAll = (p: Principal) => can(p, 'keys:manage');
  const keysAccess: RequestHandler = (req, res, next) => {
    const p = req.principal!;
    if (canManageAll(p) || can(p, 'keys:manage_own')) return next();
    res.status(403).json({ error: 'Forbidden', permission: 'keys:manage_own' });
  };
  /** The key owner a principal stands for, when it can own keys (users and service accounts). */
  const selfOwner = (p: Principal): Owner | null =>
    p.actor.type === 'user' || p.actor.type === 'service_account'
      ? { type: p.actor.type, id: p.actor.id }
      : null;

  /**
   * What a key's owner holds in the key's organisation, whatever the key's own scopes: a user's
   * membership role there (and everything, for a platform admin), or a service account's role
   * (disabled or not).
   */
  async function keyOwnerPermissions(row: {
    organizationId: string;
    ownerType: string;
    ownerId: string;
  }): Promise<Set<Permission>> {
    const held = new Set<Permission>();
    if (row.ownerType === 'service_account') {
      const account = await db.serviceAccount.findFirst({
        where: { id: row.ownerId, organizationId: row.organizationId },
        select: { role: true },
      });
      const role: unknown = account?.role;
      // A role the Hub does not know counts as holding everything (fail closed).
      if (account)
        for (const perm of isRole(role) ? ROLE_PERMISSIONS[role] : ALL_PERMISSIONS) held.add(perm);
      return held;
    }
    const user = await db.user.findUnique({
      where: { id: row.ownerId },
      select: { platformAdmin: true },
    });
    if (user?.platformAdmin) for (const perm of ALL_PERMISSIONS) held.add(perm);
    const role = await memberRole(row.organizationId, row.ownerId);
    if (role) for (const perm of ROLE_PERMISSIONS[role]) held.add(perm);
    return held;
  }

  router.get(
    '/api-keys',
    keysAccess,
    wrap(async (req, res) => {
      const p = req.principal!;
      if (canManageAll(p)) {
        res.json({ keys: await keys.list(p.orgId) });
        return;
      }
      const owner = selfOwner(p);
      res.json({ keys: owner ? await keys.list(p.orgId, owner) : [] });
    }),
  );

  router.post(
    '/api-keys',
    keysAccess,
    wrap(async (req, res) => {
      const p = req.principal!;
      const {
        name,
        scopes: rawScopes,
        serviceAccountId,
        expiresAt: rawExpiry,
        teamId: rawTeam,
      } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required' });
        return;
      }
      const scopes = parseScopes(rawScopes);
      if (!scopes) {
        res.status(400).json({ error: "scopes must be 'all' or a non-empty list of permissions" });
        return;
      }
      let expiresAt: Date | undefined;
      if (rawExpiry !== undefined && rawExpiry !== null) {
        expiresAt = new Date(rawExpiry);
        if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
          res.status(400).json({ error: 'expiresAt must be a future date' });
          return;
        }
      }
      // A key never carries more than its creator holds.
      const exceeds = scopes === 'all' ? p.scopes !== 'all' : scopes.some((perm) => !can(p, perm));
      if (exceeds) {
        res.status(403).json({ error: 'A key cannot grant more than its creator holds' });
        return;
      }

      let owner: Owner | null;
      if (serviceAccountId !== undefined) {
        if (!canManageAll(p)) {
          res.status(403).json({ error: 'Forbidden', permission: 'keys:manage' });
          return;
        }
        const account =
          typeof serviceAccountId === 'string'
            ? await db.serviceAccount.findFirst({
                where: { id: serviceAccountId, organizationId: p.orgId },
              })
            : null;
        if (!account) {
          res.status(404).json({ error: 'Service account not found' });
          return;
        }
        owner = { type: 'service_account', id: account.id };
      } else {
        owner = selfOwner(p);
        if (!owner) {
          res.status(400).json({ error: 'serviceAccountId is required for this caller' });
          return;
        }
      }
      // A key limited to a team (ADR-0038): a team of this organisation the owner is in. A caller
      // whose own key is limited makes keys limited to the same team, never wider ones.
      const teamRef = rawTeam === undefined || rawTeam === null ? (p.teamId ?? null) : rawTeam;
      let teamId: string | null = null;
      if (teamRef !== null) {
        const team =
          typeof teamRef === 'string'
            ? await db.team.findFirst({
                where: { organizationId: p.orgId, OR: [{ id: teamRef }, { name: teamRef }] },
                select: { id: true },
              })
            : null;
        if (!team) {
          res.status(400).json({ error: 'unknown_team', message: 'teamId names no team here' });
          return;
        }
        if (p.teamId && team.id !== p.teamId) {
          res
            .status(403)
            .json({ error: 'A key limited to a team can only make keys for that team' });
          return;
        }
        const member = await db.teamMember.findFirst({
          where: { teamId: team.id, actorType: owner.type, actorId: owner.id },
        });
        if (!member) {
          res.status(400).json({
            error: 'not_a_team_member',
            message: "the key's owner is not a member of that team",
          });
          return;
        }
        teamId = team.id;
      }
      try {
        const created = await keys.create({
          orgId: p.orgId,
          owner,
          name: name.trim(),
          scopes,
          expiresAt,
          teamId,
        });
        res.status(201).json(created);
      } catch (err) {
        if (!(err instanceof ApiKeyExpiryError)) throw err;
        res.status(400).json({ error: err.message, maxDays: err.maxDays });
      }
    }),
  );

  router.delete(
    '/api-keys/:id',
    keysAccess,
    wrap(async (req, res) => {
      const p = req.principal!;
      const row = await db.apiKey.findFirst({
        where: { id: req.params.id, organizationId: p.orgId },
      });
      const owner = selfOwner(p);
      const mine = !!row && !!owner && row.ownerType === owner.type && row.ownerId === owner.id;
      if (!row || (!canManageAll(p) && !mine)) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }
      // Revoking your own key always works; someone else's only when they hold nothing more.
      if (
        !mine &&
        refuseTargetBeyondCaller(
          p,
          await keyOwnerPermissions(row),
          res,
          "This key's owner holds permissions the caller does not",
        )
      ) {
        return;
      }
      if (!(await keys.revoke(p.orgId, row.id))) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }
      res.status(204).end();
    }),
  );

  // ── Members ───
  router.get(
    '/members',
    membersManage,
    wrap(async (req, res) => {
      const rows = await db.membership.findMany({
        where: { organizationId: req.principal!.orgId },
        include: { user: true },
      });
      const members = rows
        .map(memberView)
        .sort((a: any, b: any) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
      res.json({ members });
    }),
  );

  router.post(
    '/members/invite',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const { email, role } = req.body ?? {};
      if (typeof email !== 'string' || !email.includes('@')) {
        res.status(400).json({ error: 'A valid email is required' });
        return;
      }
      if (!isRole(role)) {
        res.status(400).json({ error: `role must be one of ${MEMBERSHIP_ROLES.join(', ')}` });
        return;
      }
      if (refuseRoleBeyondGrantor(p, role, res)) return;
      try {
        const link = await tokens.createInvite(p.orgId, email, role, p.actor.id, {
          baseUrl: requestOrigin(req),
        });
        // Emailed to the person when the Hub can (unless the admin asks for the link itself);
        // the link is then not shown to the admin at all.
        if (deps.mailer?.enabled && req.body?.deliver !== 'link') {
          const org = await db.organization.findUnique({ where: { id: p.orgId } });
          await deps.mailer.sendInvite(email.trim(), org?.name ?? 'Xenon', link);
          res.json({ sent: true, to: email.trim(), expiresAt: link.expiresAt });
          return;
        }
        res.json(link);
      } catch (err) {
        if (err instanceof InviteSsoOnlyError) {
          res.status(409).json({ error: err.code, message: err.message });
          return;
        }
        if (/already a member/.test((err as Error)?.message ?? '')) {
          res.status(409).json({ error: 'User is already a member of this organisation' });
          return;
        }
        throw err;
      }
    }),
  );

  router.patch(
    '/members/:userId',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const { role } = req.body ?? {};
      if (!isRole(role)) {
        res.status(400).json({ error: `role must be one of ${MEMBERSHIP_ROLES.join(', ')}` });
        return;
      }
      if (refuseRoleBeyondGrantor(p, role, res)) return;
      const current = await memberRole(p.orgId, req.params.userId);
      if (!current) {
        res.status(404).json({ error: 'Member not found' });
        return;
      }
      if (refuseTargetBeyondCaller(p, ROLE_PERMISSIONS[current], res)) return;
      try {
        await users.changeRole(p.orgId, req.params.userId, role);
      } catch (err) {
        if (NOT_A_MEMBER.test((err as Error)?.message ?? '')) {
          res.status(404).json({ error: 'Member not found' });
          return;
        }
        throw err;
      }
      const m = await db.membership.findUnique({
        where: { userId_organizationId: { userId: req.params.userId, organizationId: p.orgId } },
        include: { user: true },
      });
      res.json({ member: m ? memberView(m) : null });
    }),
  );

  router.delete(
    '/members/:userId',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const current = await memberRole(p.orgId, req.params.userId);
      if (!current) {
        res.status(404).json({ error: 'Member not found' });
        return;
      }
      if (refuseTargetBeyondCaller(p, ROLE_PERMISSIONS[current], res)) return;
      try {
        await users.removeMembership(p.orgId, req.params.userId);
      } catch (err) {
        if (NOT_A_MEMBER.test((err as Error)?.message ?? '')) {
          res.status(404).json({ error: 'Member not found' });
          return;
        }
        throw err;
      }
      res.status(204).end();
    }),
  );

  /**
   * Flags a member as break-glass: they keep signing in with their local password when the
   * organisation's SSO turns local passwords off. Org admins only (members:manage), and like every
   * change to a member, not on someone who holds more than the caller.
   */
  router.put(
    '/users/:userId/break-glass',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const { value } = req.body ?? {};
      if (typeof value !== 'boolean') {
        res.status(400).json({ error: 'value must be true or false' });
        return;
      }
      const current = await memberRole(p.orgId, req.params.userId);
      if (!current) {
        res.status(404).json({ error: 'Member not found' });
        return;
      }
      if (refuseTargetBeyondCaller(p, ROLE_PERMISSIONS[current], res)) return;
      try {
        await users.setBreakGlass(p.orgId, req.params.userId, value, p);
      } catch (err) {
        if (NOT_A_MEMBER.test((err as Error)?.message ?? '')) {
          res.status(404).json({ error: 'Member not found' });
          return;
        }
        throw err;
      }
      const m = await db.membership.findUnique({
        where: { userId_organizationId: { userId: req.params.userId, organizationId: p.orgId } },
        include: { user: true },
      });
      res.json({ member: m ? memberView(m) : null });
    }),
  );

  /**
   * A platform admin may reset anyone. An org admin only a member of their organisation whose every
   * membership is in it and who is not a platform admin: otherwise the link would take over an
   * account with rights elsewhere.
   */
  /**
   * Whether the caller may take over `userId`'s sign-in (a reset link, a second-factor reset):
   * answers 404 or 403 itself and returns null when not, else the user and their memberships. A
   * platform admin may act on anyone; an org admin only on a member of their organisation whose
   * every membership is in it and who is not a platform admin, and never on someone holding more
   * than the caller.
   */
  async function accountTakeoverTarget(req: Request, res: Response) {
    const p = req.principal!;
    const userId = req.params.userId;
    const user = await db.user.findUnique({ where: { id: userId } });
    const memberships: Array<{ organizationId: string; role: MembershipRole }> = user
      ? await db.membership.findMany({
          where: { userId },
          select: { organizationId: true, role: true },
        })
      : [];
    if (!p.platformAdmin) {
      if (!memberships.some((m: any) => m.organizationId === p.orgId)) {
        res.status(404).json({ error: 'Member not found' });
        return null;
      }
      if (user.platformAdmin || memberships.some((m: any) => m.organizationId !== p.orgId)) {
        res
          .status(403)
          .json({ error: 'Only a platform admin can reset this user (rights elsewhere)' });
        return null;
      }
    } else if (!user) {
      res.status(404).json({ error: 'User not found' });
      return null;
    }
    const held = new Set<Permission>(user.platformAdmin ? ALL_PERMISSIONS : []);
    for (const m of memberships) for (const perm of ROLE_PERMISSIONS[m.role]) held.add(perm);
    if (refuseTargetBeyondCaller(p, held, res)) return null;
    return user;
  }

  /**
   * Removes a member's second factor (a lost phone, ADR-0052), under the reset link's rule: the
   * person enrolls again at their next sign-in where it is required. Their browser sign-ins end;
   * their keys keep working.
   */
  router.delete(
    '/members/:userId/mfa',
    membersManage,
    wrap(async (req, res) => {
      if (!mfa) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const user = await accountTakeoverTarget(req, res);
      if (!user) return;
      const removed = await mfa.remove(user.id);
      if (removed) {
        await users.endSignIns(user.id, 'mfa');
        await audit?.record({
          orgId: req.principal!.orgId,
          action: 'member.mfa_reset',
          target: { type: 'user', id: user.id },
        });
      }
      res.json({ removed });
    }),
  );

  router.post(
    '/members/:userId/reset-link',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const userId = req.params.userId;
      const user = await db.user.findUnique({ where: { id: userId } });
      const memberships: Array<{ organizationId: string; role: MembershipRole }> = user
        ? await db.membership.findMany({
            where: { userId },
            select: { organizationId: true, role: true },
          })
        : [];
      if (!p.platformAdmin) {
        if (!memberships.some((m: any) => m.organizationId === p.orgId)) {
          res.status(404).json({ error: 'Member not found' });
          return;
        }
        if (user.platformAdmin || memberships.some((m: any) => m.organizationId !== p.orgId)) {
          res
            .status(403)
            .json({ error: 'Only a platform admin can reset this user (rights elsewhere)' });
          return;
        }
      } else if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      // A reset link takes over the whole account: everything it holds, in every organisation.
      const held = new Set<Permission>(user.platformAdmin ? ALL_PERMISSIONS : []);
      for (const m of memberships) for (const perm of ROLE_PERMISSIONS[m.role]) held.add(perm);
      if (refuseTargetBeyondCaller(p, held, res)) return;
      const link = await tokens.createReset(userId, { baseUrl: requestOrigin(req) });
      if (deps.mailer?.enabled && req.body?.deliver !== 'link') {
        await deps.mailer.sendReset(user.email, link);
        res.json({ sent: true, to: user.email, expiresAt: link.expiresAt });
        return;
      }
      res.json(link);
    }),
  );

  // ── Service accounts ───
  router.get(
    '/service-accounts',
    membersManage,
    wrap(async (req, res) => {
      res.json({ serviceAccounts: await users.listServiceAccounts(req.principal!.orgId) });
    }),
  );

  router.post(
    '/service-accounts',
    membersManage,
    wrap(async (req, res) => {
      const p = req.principal!;
      const { name, role } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'name is required' });
        return;
      }
      if (!isRole(role)) {
        res.status(400).json({ error: `role must be one of ${MEMBERSHIP_ROLES.join(', ')}` });
        return;
      }
      if (refuseRoleBeyondGrantor(p, role, res)) return;
      const serviceAccount = await users.createServiceAccount(
        p.orgId,
        name.trim(),
        role,
        p.actor.id,
      );
      res.status(201).json({ serviceAccount });
    }),
  );

  router.patch(
    '/service-accounts/:id',
    membersManage,
    wrap(async (req, res) => {
      const { role, disabled } = req.body ?? {};
      if (role !== undefined && !isRole(role)) {
        res.status(400).json({ error: `role must be one of ${MEMBERSHIP_ROLES.join(', ')}` });
        return;
      }
      if (disabled !== undefined && typeof disabled !== 'boolean') {
        res.status(400).json({ error: 'disabled must be true or false' });
        return;
      }
      const p = req.principal!;
      if (role !== undefined && refuseRoleBeyondGrantor(p, role, res)) return;
      // Disabling or re-roling an account acts on everything it holds now.
      const current = await db.serviceAccount.findFirst({
        where: { id: req.params.id, organizationId: p.orgId },
        select: { role: true },
      });
      if (!current) {
        res.status(404).json({ error: 'Service account not found' });
        return;
      }
      // A role the Hub does not know counts as holding everything (fail closed).
      const currentRole: unknown = current.role;
      if (
        refuseTargetBeyondCaller(
          p,
          isRole(currentRole) ? ROLE_PERMISSIONS[currentRole] : ALL_PERMISSIONS,
          res,
          'This service account holds permissions the caller does not',
        )
      ) {
        return;
      }
      const serviceAccount = await users.updateServiceAccount(p.orgId, req.params.id, {
        role,
        disabled,
      });
      if (!serviceAccount) {
        res.status(404).json({ error: 'Service account not found' });
        return;
      }
      res.json({ serviceAccount });
    }),
  );

  // ── Organisations (platform admins) ───
  router.get(
    '/organizations',
    orgsManage,
    wrap(async (_req, res) => {
      const organizations = await db.organization.findMany({ orderBy: { name: 'asc' } });
      res.json({ organizations });
    }),
  );

  router.post(
    '/organizations',
    orgsManage,
    wrap(async (req, res) => {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name) {
        res.status(400).json({ error: 'name is required' });
        return;
      }
      const base = slugify(name);
      for (let n = 1; ; n++) {
        const slug = n === 1 ? base : `${base}-${n}`;
        try {
          const organization = await db.organization.create({ data: { name, slug } });
          res.status(201).json({ organization });
          return;
        } catch (err: any) {
          // Slug taken (also by a concurrent create): try the next suffix.
          if (err?.code === 'P2002' && n < 50) continue;
          throw err;
        }
      }
    }),
  );

  return router;
}
