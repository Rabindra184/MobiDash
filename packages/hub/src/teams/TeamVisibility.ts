import type { Principal } from '../auth/principal';
import { poolAllows, poolHasTeam, seesEverything } from './access';

type Who = Pick<Principal, 'orgId' | 'actor' | 'role' | 'platformAdmin'> &
  Partial<Pick<Principal, 'teamId'>>;

/**
 * Which devices, and what was done on them, a principal may see (docs/adr/0038).
 *
 * A device of a pool that lists a team is hidden from everyone the pool does not let use it,
 * below org admin: it is left out of lists and answered 404 like a device that does not exist.
 * A session, its recording, evidence and artifacts follow its device, except that the session's
 * creator always sees their own. Everything else is unchanged: a device in no pool, or in a pool
 * of people only, is visible to the whole organisation as before.
 *
 * Read on every request, so adding someone to a team, or a device to a team's pool, shows at once.
 */
export class TeamVisibility {
  constructor(private readonly db: any) {}

  /** Udids of the organisation hidden from `p`; empty for someone who sees everything. */
  async hiddenUdids(p: Who): Promise<Set<string>> {
    if (seesEverything(p)) return new Set();
    return this.udidsNotAllowed(p);
  }

  /**
   * As `hiddenUdids`, except that a key limited to a team is held to it even when its role is
   * org admin. Used where what is read leaves the caller's hands (the Selector Health digest
   * goes to webhooks the caller chooses), so a team-limited admin key cannot carry other teams'
   * data out. Without a team the admin sees everything, as everywhere else.
   */
  async hiddenUdidsHeldToTeam(p: Who): Promise<Set<string>> {
    if (!p.teamId && seesEverything(p)) return new Set();
    return this.udidsNotAllowed(p);
  }

  private async udidsNotAllowed(p: Who): Promise<Set<string>> {
    const rows: { udid: string }[] = await this.db.$queryRawUnsafe(
      `SELECT pd.udid FROM device_pool_devices pd
        WHERE pd.organization_id = $1
          AND ${poolHasTeam('pd.pool_id')}
          AND NOT ${poolAllows('pd.pool_id', '$2', '$3', '$4')}`,
      p.orgId,
      p.actor.type,
      p.actor.id,
      p.teamId ?? null,
    );
    return new Set(rows.map((r) => r.udid));
  }

  async deviceHidden(p: Who, udid: string): Promise<boolean> {
    if (seesEverything(p)) return false;
    return (await this.hiddenUdids(p)).has(udid);
  }

  /** `Device.id`s of the hidden udids' rows (a udid can have a row per host). */
  async hiddenDeviceIds(p: Who): Promise<string[]> {
    const udids = await this.hiddenUdids(p);
    if (udids.size === 0) return [];
    const rows = await this.db.device.findMany({
      where: { organizationId: p.orgId, udid: { in: [...udids] } },
      select: { id: true },
    });
    return rows.map((r: { id: string }) => r.id);
  }

  /**
   * True when session `sessionId` of the organisation ran, or runs, on a device hidden from `p`
   * and `p` did not create it. False for an unknown id: the caller answers that as before.
   */
  async sessionHidden(p: Who, sessionId: string): Promise<boolean> {
    if (seesEverything(p)) return false;
    const [row] = await this.db.$queryRawUnsafe(
      `SELECT r.created_by_type AS "type", r.created_by_id AS "id",
              COALESCE(s.device_udid, d.udid) AS udid
         FROM session_requests r
         LEFT JOIN "Session" s ON s.id = r.id
         LEFT JOIN device_leases l ON l.id = r.lease_id
         LEFT JOIN "Device" d ON d.id = l.device_id
        WHERE r.id = $1 AND r.organization_id = $2`,
      sessionId,
      p.orgId,
    );
    if (!row) return this.legacySessionHidden(p, sessionId);
    if (row.type === p.actor.type && row.id === p.actor.id) return false;
    if (!row.udid) return false;
    return this.deviceHidden(p, row.udid);
  }

  /** A run in the `Session` table alone (the legacy path): by its device only. */
  private async legacySessionHidden(p: Who, sessionId: string): Promise<boolean> {
    const s = await this.db.session.findFirst({
      where: { id: sessionId, organizationId: p.orgId },
      select: { deviceUdid: true },
    });
    return s ? this.deviceHidden(p, s.deviceUdid) : false;
  }

  /** True when any member of the group is hidden from `p`: a group is seen whole or not at all. */
  async groupHidden(p: Who, groupId: string): Promise<boolean> {
    if (seesEverything(p)) return false;
    const members: { id: string }[] = await this.db.$queryRawUnsafe(
      `SELECT id FROM session_requests WHERE group_id = $1 AND organization_id = $2`,
      groupId,
      p.orgId,
    );
    for (const m of members) if (await this.sessionHidden(p, m.id)) return true;
    return false;
  }

  /**
   * The teams whose apps and team-only things `p` may see: every team they are in, or only the
   * key's team for a key limited to one. Null for someone who sees everything.
   */
  async visibleTeamIds(p: Who): Promise<string[] | null> {
    if (seesEverything(p)) return null;
    const rows = await this.db.teamMember.findMany({
      where: {
        actorType: p.actor.type,
        actorId: p.actor.id,
        team: { organizationId: p.orgId },
        ...(p.teamId ? { teamId: p.teamId } : {}),
      },
      select: { teamId: true },
    });
    return rows.map((r: { teamId: string }) => r.teamId);
  }

  /** A library app of team `teamId` (null: shared) is hidden from `p`. */
  async appHidden(p: Who, teamId: string | null | undefined): Promise<boolean> {
    if (!teamId) return false;
    const teams = await this.visibleTeamIds(p);
    return teams !== null && !teams.includes(teamId);
  }

  /**
   * An artifact is hidden with its session (a session's own creator keeps it), or with its
   * device when it has no session; an app's file with its app's team.
   */
  async artifactHidden(
    p: Who,
    a: { id: string; kind: string; sessionId: string | null; deviceId: string | null },
  ): Promise<boolean> {
    if (seesEverything(p)) return false;
    if (a.kind === 'app') {
      const app = await this.db.libraryApp.findFirst({
        where: { artifactId: a.id, organizationId: p.orgId },
        select: { teamId: true },
      });
      if (app && (await this.appHidden(p, app.teamId))) return true;
    }
    if (a.sessionId) return this.sessionHidden(p, a.sessionId);
    if (!a.deviceId) return false;
    const device = await this.db.device.findFirst({
      where: { id: a.deviceId, organizationId: p.orgId },
      select: { udid: true },
    });
    return !!device && (await this.deviceHidden(p, device.udid));
  }

  /**
   * For an artifact list without a session: what to leave out. Artifacts of hidden devices (all
   * of them: the caller's own runs there are listed by session) and files of hidden teams' apps.
   */
  async artifactExclusions(p: Who): Promise<{ deviceIds: string[]; ids: string[] } | null> {
    if (seesEverything(p)) return null;
    const [deviceIds, teams] = await Promise.all([this.hiddenDeviceIds(p), this.visibleTeamIds(p)]);
    const apps = await this.db.libraryApp.findMany({
      where: {
        organizationId: p.orgId,
        teamId: { not: null, ...(teams && teams.length ? { notIn: teams } : {}) },
      },
      select: { artifactId: true },
    });
    return { deviceIds, ids: apps.map((a: { artifactId: string }) => a.artifactId) };
  }

  /**
   * What run-history SQL needs to leave out what `p` may not see: the hidden udids and who `p` is
   * (their own sessions stay). Null when nothing is hidden from them.
   */
  async runScope(p: Who): Promise<RunScope | null> {
    const hidden = await this.hiddenUdids(p);
    if (hidden.size === 0) return null;
    return { hidden: [...hidden], actorType: p.actor.type, actorId: p.actor.id };
  }
}

export interface RunScope {
  hidden: string[];
  actorType: string;
  actorId: string;
}
