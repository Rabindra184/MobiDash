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

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;

/** SQL: the teams listed on pool `poolId` that admit the actor (it is a member of them). */
const admittingTeams = (poolId: string, actorType: string, actorId: string): string =>
  `SELECT xat.actor_id AS team_id FROM device_pool_members xat
     JOIN team_members xam ON xam.team_id = xat.actor_id
    WHERE xat.pool_id = ${poolId} AND xat.actor_type = 'team'
      AND xam.actor_type = ${actorType} AND xam.actor_id = ${actorId}`;

/** SQL: the actor is listed on pool `poolId` by name. */
const listedByName = (poolId: string, actorType: string, actorId: string): string =>
  `EXISTS (SELECT 1 FROM device_pool_members xpn
            WHERE xpn.pool_id = ${poolId}
              AND xpn.actor_type = ${actorType} AND xpn.actor_id = ${actorId})`;

/**
 * SQL: the team a grant of a device of pool `poolId` (NULL: in no pool) to the actor is charged
 * to (ADR-0046), or NULL when none is:
 *
 * - a request that names a team (`team`, from `xenon:team` or a key limited to one) charges that
 *   team, whatever device it gets;
 * - otherwise a device in no pool, or of a pool that lists the actor by name, charges nobody;
 * - otherwise the one team of the pool that admits the actor is charged. When several do, none
 *   is charged here, and `teamAmbiguous` says whether the grant must be refused instead.
 *
 * A device reserved for the request keeps the team its reservation is charged to (LeaseService):
 * it is the same device, counted once.
 */
export function chargedTeam(
  poolId: string,
  actorType: string,
  actorId: string,
  team: string,
): string {
  return `(CASE WHEN ${team}::text IS NOT NULL THEN ${team}::text
                WHEN ${poolId} IS NULL THEN NULL
                WHEN ${listedByName(poolId, actorType, actorId)} THEN NULL
                ELSE (SELECT CASE WHEN count(*) = 1 THEN min(xct.team_id) END
                        FROM (${admittingTeams(poolId, actorType, actorId)}) xct)
           END)`;
}

/**
 * SQL: granting a device of pool `poolId` to the actor could charge any of several teams and at
 * least one of them has a device limit, so the request must name its team (400 `team_required`,
 * ADR-0046). Never true when the request names a team or the pool lists the actor by name.
 */
export function teamAmbiguous(
  poolId: string,
  actorType: string,
  actorId: string,
  team: string,
): string {
  return `(${team}::text IS NULL AND ${poolId} IS NOT NULL
           AND NOT ${listedByName(poolId, actorType, actorId)}
           AND (SELECT count(*) FROM (${admittingTeams(poolId, actorType, actorId)}) xcn) > 1
           AND EXISTS (SELECT 1 FROM (${admittingTeams(poolId, actorType, actorId)}) xcl
                         JOIN teams xtl ON xtl.id = xcl.team_id
                        WHERE xtl.max_devices IS NOT NULL))`;
}

/**
 * SQL: how many distinct devices the team `team` holds now: live (ACTIVE, not overdue) leases of
 * either kind charged to it. A device held by a reservation or an SDK lease and by a session on
 * it counts once. The one count of grants (LeaseService) and of the Teams API (`inUse`).
 */
export function teamDevicesInUse(team: string): string {
  return `(SELECT count(DISTINCT xtu.device_id)::int FROM device_leases xtu
            WHERE xtu.team_id = ${team} AND xtu.state = 'ACTIVE' AND xtu.expires_at > ${NOW})`;
}

/**
 * SQL taking the advisory lock of one team's device count (`$1` = `hashtext(team id)`, the lock
 * key): grants charged to the team take turns, so two Hub processes never both take its last
 * device (ADR-0046).
 */
export const TEAM_QUOTA_LOCK = `SELECT pg_advisory_xact_lock(hashtext('xenon.team-quota'), $1::int)::text`;

/** What granting one candidate device would charge (LeaseService). */
export interface Charge {
  chargedTeam: string | null;
  /** The charged team's limit; null for none. */
  teamLimit: number | null;
  /** Distinct devices the charged team holds now. */
  teamInUse: number;
  /** The device is already among them (reserved for this request), so it adds nothing. */
  counted: boolean;
}

/**
 * Whether granting all of `assigned` at once keeps every charged team within its limit
 * (`within`), and whether it ever could, once the team's other devices are given back (`fits`).
 * The devices are distinct, so each one not already counted adds one to its team.
 */
export function groupQuota(assigned: Charge[]): { within: boolean; fits: boolean } {
  const added = new Map<string, { n: number; limit: number; inUse: number }>();
  for (const c of assigned) {
    if (c.chargedTeam === null || c.teamLimit === null || c.counted) continue;
    const t = added.get(c.chargedTeam) ?? { n: 0, limit: c.teamLimit, inUse: c.teamInUse };
    t.n += 1;
    added.set(c.chargedTeam, t);
  }
  let within = true;
  let fits = true;
  for (const t of added.values()) {
    if (t.inUse + t.n > t.limit) within = false;
    if (t.n > t.limit) fits = false;
  }
  return { within, fits };
}
