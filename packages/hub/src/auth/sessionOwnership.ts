import { can, type Principal, type Role } from './principal';

/** Who created a session, as stored in `session_requests.created_by_type / created_by_id`. */
export interface SessionCreator {
  createdByType: string | null;
  createdById: string | null;
}

/**
 * Roles that may act on (control, renew, end, send WebDriver commands to) a session someone else
 * of their organisation created. An allow-list: any role not named here, including one added later,
 * acts only on its own sessions. Platform admins and the bootstrap principal are allowed too. In
 * every case the principal must also hold `devices:maintain` within its scopes.
 */
export const ROLES_ACTING_ON_OTHERS_SESSIONS: readonly Role[] = ['org_admin', 'platform_admin'];

/** The refusal message when a session belongs to someone else of the caller's organisation. */
export const SESSION_OWNED_BY_ANOTHER = 'session belongs to another user';

/**
 * The permission that carries the override, checked through `can` so a key's scopes apply: an org
 * admin's key narrowed to, say, `sessions:create` acts like an engineer's (own sessions only).
 * Keys narrow a role, never widen it.
 */
export const OTHERS_SESSIONS_PERMISSION = 'devices:maintain' as const;

/** True when `p` may act on sessions of its organisation that it did not create. */
export function actsOnOthersSessions(p: Principal): boolean {
  const role =
    p.platformAdmin ||
    p.actor.type === 'bootstrap' ||
    ROLES_ACTING_ON_OTHERS_SESSIONS.includes(p.role);
  return role && can(p, OTHERS_SESSIONS_PERMISSION);
}

/**
 * Whether `p` may act on a session of its organisation created by `creator`. The caller has already
 * checked the organisation (another organisation's session answers 404) and the permission. A
 * session with no recorded creator belongs to nobody, so only roles that act on others' sessions
 * may act on it.
 */
export function mayActOnSession(p: Principal, creator: SessionCreator | null | undefined): boolean {
  if (actsOnOthersSessions(p)) return true;
  return (
    !!creator &&
    creator.createdById !== null &&
    creator.createdByType === p.actor.type &&
    creator.createdById === p.actor.id
  );
}

/**
 * Whether `p` may attach the live inspector to a running session (ADR-0042, amended 2026-11-29):
 * read its page source and window and run finds, never act. Its creator may, with what `/wd/hub`
 * already asks of them (`sessions:create`). Anyone else needs a role on the allow-list above and
 * `devices:control` within its scopes, not `devices:maintain`: reading the screen someone else's
 * test is on is watching with an element tree, not acting on their session.
 */
export function mayInspectSession(
  p: Principal,
  creator: SessionCreator | null | undefined,
): boolean {
  const isCreator =
    !!creator &&
    creator.createdById !== null &&
    creator.createdByType === p.actor.type &&
    creator.createdById === p.actor.id;
  if (isCreator && can(p, 'sessions:create')) return true;
  const role =
    p.platformAdmin ||
    p.actor.type === 'bootstrap' ||
    ROLES_ACTING_ON_OTHERS_SESSIONS.includes(p.role);
  return role && can(p, 'devices:control');
}
