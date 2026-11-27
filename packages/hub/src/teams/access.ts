import type { Principal } from '../auth/principal';

/**
 * Who a team rule applies to (docs/adr/0038). Org admins, platform admins and the bootstrap key
 * see every device of the organisation; everyone else sees a device of a pool that lists a team
 * only when that pool lets them use it. Seeing is not using: an admin still needs to be on a pool
 * to be granted its devices (ADR-0020).
 */
export function seesEverything(p: Pick<Principal, 'role' | 'platformAdmin' | 'actor'>): boolean {
  return (
    p.platformAdmin ||
    p.actor.type === 'bootstrap' ||
    p.role === 'org_admin' ||
    p.role === 'platform_admin'
  );
}

/**
 * SQL: the pool `poolId` lets the actor use its devices, by being listed on it or by being in a
 * team it lists. With `team` not null (a key limited to one team, or `xenon:team`), only that team
 * counts; being listed by name still does. Each argument is a SQL expression or placeholder; the
 * one rule for leases (LeaseService), reservations and visibility (TeamVisibility).
 */
export function poolAllows(
  poolId: string,
  actorType: string,
  actorId: string,
  team: string,
): string {
  return `EXISTS (SELECT 1 FROM device_pool_members xpm
                   WHERE xpm.pool_id = ${poolId}
                     AND ((xpm.actor_type = ${actorType} AND xpm.actor_id = ${actorId})
                       OR (xpm.actor_type = 'team' AND EXISTS (
                             SELECT 1 FROM team_members xtm
                              WHERE xtm.team_id = xpm.actor_id
                                AND xtm.actor_type = ${actorType} AND xtm.actor_id = ${actorId}
                                AND (${team}::text IS NULL OR xtm.team_id = ${team})))))`;
}

/** SQL: the pool `poolId` lists at least one team, so its devices are hidden from non-members. */
export function poolHasTeam(poolId: string): string {
  return `EXISTS (SELECT 1 FROM device_pool_members xpt
                   WHERE xpt.pool_id = ${poolId} AND xpt.actor_type = 'team')`;
}
