import { audited, NO_AUDIT, type AuditSink } from '../audit/AuditService';
import type { Principal } from '../auth/principal';
import { seesEverything, teamDevicesInUse } from './access';

/**
 * Teams of one organisation (docs/adr/0038): named sets of users and service accounts. A team
 * restricts nothing by itself; a pool that lists it grants the pool's devices to its members and
 * hides them from everyone else below org admin. Keys and library apps can belong to a team.
 */
export interface TeamMemberRef {
  type: 'user' | 'service_account';
  id: string;
}

export interface TeamView {
  id: string;
  name: string;
  description: string | null;
  members: TeamMemberRef[];
  /** Names of the pools that list the team, sorted. */
  pools: string[];
  /** Most devices the team may hold at once (ADR-0046); null is unlimited. */
  maxDevices: number | null;
  /** Devices the team holds now through leases charged to it; names none of them. */
  inUse: number;
  createdAt: string;
  updatedAt: string;
}

export class TeamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'TeamError';
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_DESCRIPTION = 500;
const MAX_MEMBERS = 500;
const MEMBER_TYPES = new Set(['user', 'service_account']);

const invalid = (message: string) => new TeamError(400, 'invalid_request', message);

function parseName(value: unknown): string {
  if (typeof value !== 'string' || !NAME.test(value)) {
    throw invalid(
      'name must be 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit',
    );
  }
  return value;
}

function parseDescription(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_DESCRIPTION) {
    throw invalid(`description must be a string of at most ${MAX_DESCRIPTION} characters`);
  }
  return value;
}

/** Highest device limit accepted: far beyond any lab, low enough to stay an int. */
export const MAX_DEVICE_LIMIT = 100_000;

/** A team's device limit: null clears it; 0 lets the team hold no device at all. */
export function parseMaxDevices(value: unknown): number | null {
  if (value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_DEVICE_LIMIT
  ) {
    throw invalid(`maxDevices must be null or a whole number from 0 to ${MAX_DEVICE_LIMIT}`);
  }
  return value;
}

export function parseMember(value: unknown): TeamMemberRef {
  const m = value as { type?: unknown; id?: unknown } | null;
  if (
    typeof m !== 'object' ||
    m === null ||
    !MEMBER_TYPES.has(m.type as string) ||
    typeof m.id !== 'string' ||
    m.id === '' ||
    m.id.length > 256
  ) {
    throw invalid('a member must be { type: user | service_account, id }');
  }
  return { type: m.type as TeamMemberRef['type'], id: m.id };
}

function parseMembers(value: unknown): TeamMemberRef[] {
  if (!Array.isArray(value) || value.length > MAX_MEMBERS) {
    throw invalid(`members must be an array of at most ${MAX_MEMBERS} { type, id } objects`);
  }
  const seen = new Map<string, TeamMemberRef>();
  for (const m of value) {
    const member = parseMember(m);
    seen.set(`${member.type}:${member.id}`, member);
  }
  return [...seen.values()];
}

const isUniqueViolation = (err: unknown) => (err as { code?: unknown })?.code === 'P2002';

export class TeamService {
  constructor(
    private readonly db: any,
    private readonly audit: AuditSink = NO_AUDIT,
  ) {}

  private async view(row: any): Promise<TeamView> {
    const pools = await this.db.devicePoolMember.findMany({
      where: { actorType: 'team', actorId: row.id },
      select: { pool: { select: { name: true } } },
    });
    // The count grants enforce, so the dashboard never disagrees with them.
    const [count] = await this.db.$queryRawUnsafe(`SELECT ${teamDevicesInUse('$1')} AS n`, row.id);
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      members: row.members
        .map((m: any) => ({ type: m.actorType, id: m.actorId }))
        .sort((a: TeamMemberRef, b: TeamMemberRef) =>
          `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`),
        ),
      pools: pools.map((p: any) => p.pool.name).sort(),
      maxDevices: row.maxDevices ?? null,
      inUse: Number(count?.n ?? 0),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * The teams the principal may see: every team for an org admin, otherwise the teams they are
   * in (only the key's team for a key limited to one).
   */
  private visibleWhere(p: Principal): Record<string, unknown> {
    if (seesEverything(p)) return { organizationId: p.orgId };
    return {
      organizationId: p.orgId,
      members: { some: { actorType: p.actor.type, actorId: p.actor.id } },
      ...(p.teamId ? { id: p.teamId } : {}),
    };
  }

  async list(p: Principal): Promise<TeamView[]> {
    const rows = await this.db.team.findMany({
      where: this.visibleWhere(p),
      include: { members: true },
      orderBy: { name: 'asc' },
    });
    return Promise.all(rows.map((r: any) => this.view(r)));
  }

  /** Null when unknown, another organisation's, or one the principal may not see. */
  async get(p: Principal, id: string): Promise<TeamView | null> {
    const row = await this.db.team.findFirst({
      where: { AND: [this.visibleWhere(p), { id }] },
      include: { members: true },
    });
    return row ? this.view(row) : null;
  }

  /** A team of the organisation by id or name; null when there is none. */
  async resolve(orgId: string, ref: string): Promise<{ id: string; name: string } | null> {
    return this.db.team.findFirst({
      where: { organizationId: orgId, OR: [{ id: ref }, { name: ref }] },
      select: { id: true, name: true },
    });
  }

  async isMember(teamId: string, actor: { type: string; id: string }): Promise<boolean> {
    const row = await this.db.teamMember.findUnique({
      where: {
        teamId_actorType_actorId: { teamId, actorType: actor.type, actorId: actor.id },
      },
    });
    return row !== null;
  }

  async create(
    orgId: string,
    input: { name?: unknown; description?: unknown; members?: unknown; maxDevices?: unknown },
  ): Promise<TeamView> {
    const name = parseName(input.name);
    return audited(
      this.audit,
      { orgId, action: 'team.create', target: { type: 'team', id: name }, detail: { name } },
      async () => {
        const description =
          input.description === undefined ? null : parseDescription(input.description);
        const members = input.members === undefined ? [] : parseMembers(input.members);
        const maxDevices =
          input.maxDevices === undefined ? null : parseMaxDevices(input.maxDevices);
        await this.checkMembers(orgId, members);
        try {
          const row = await this.db.team.create({
            data: {
              organizationId: orgId,
              name,
              description,
              maxDevices,
              members: {
                create: members.map((m) => ({ actorType: m.type, actorId: m.id })),
              },
            },
            include: { members: true },
          });
          return this.view(row);
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new TeamError(409, 'name_taken', `the name ${name} is taken`);
          }
          throw err;
        }
      },
      (view) => ({
        target: { type: 'team', id: view.id },
        detail: { name: view.name, members: view.members.length, maxDevices: view.maxDevices },
      }),
    );
  }

  /**
   * Renames or redescribes it, or sets its device limit (ADR-0046). Lowering the limit below what
   * the team holds ends nothing: it only stops new grants until the team is back under it. Null
   * when unknown or another organisation's.
   */
  async update(
    orgId: string,
    id: string,
    input: { name?: unknown; description?: unknown; maxDevices?: unknown },
  ): Promise<TeamView | null> {
    const existing = await this.db.team.findFirst({ where: { id, organizationId: orgId } });
    if (!existing) return null;
    return audited(
      this.audit,
      {
        orgId,
        action: 'team.update',
        target: { type: 'team', id },
        detail: { name: existing.name },
      },
      async () => {
        const name = input.name === undefined ? undefined : parseName(input.name);
        const description =
          input.description === undefined ? undefined : parseDescription(input.description);
        const maxDevices =
          input.maxDevices === undefined ? undefined : parseMaxDevices(input.maxDevices);
        try {
          const row = await this.db.team.update({
            where: { id },
            data: {
              ...(name !== undefined && { name }),
              ...(description !== undefined && { description }),
              ...(maxDevices !== undefined && { maxDevices }),
            },
            include: { members: true },
          });
          return this.view(row);
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new TeamError(409, 'name_taken', `the name ${name} is taken`);
          }
          throw err;
        }
      },
      (view) => ({
        detail: {
          name: view.name,
          // Audit details are flat: the limit before and after, null for unlimited.
          ...(input.maxDevices !== undefined && {
            maxDevicesBefore: existing.maxDevices ?? null,
            maxDevicesAfter: view.maxDevices,
          }),
        },
      }),
    );
  }

  /** Null when the team is unknown or another organisation's. Adding a member twice is a no-op. */
  async addMember(orgId: string, id: string, input: unknown): Promise<TeamView | null> {
    const team = await this.db.team.findFirst({ where: { id, organizationId: orgId } });
    if (!team) return null;
    const member = parseMember(input);
    return audited(
      this.audit,
      {
        orgId,
        action: 'team.member_add',
        target: { type: 'team', id },
        detail: { name: team.name, memberType: member.type, memberId: member.id },
      },
      async () => {
        await this.checkMembers(orgId, [member]);
        await this.db.teamMember.upsert({
          where: {
            teamId_actorType_actorId: { teamId: id, actorType: member.type, actorId: member.id },
          },
          create: { teamId: id, actorType: member.type, actorId: member.id },
          update: {},
        });
        return this.view(
          await this.db.team.findUnique({ where: { id }, include: { members: true } }),
        );
      },
    );
  }

  /** Null when the team is unknown or another organisation's; removing a non-member is a no-op. */
  async removeMember(
    orgId: string,
    id: string,
    member: { type: string; id: string },
  ): Promise<TeamView | null> {
    const team = await this.db.team.findFirst({ where: { id, organizationId: orgId } });
    if (!team) return null;
    return audited(
      this.audit,
      {
        orgId,
        action: 'team.member_remove',
        target: { type: 'team', id },
        detail: { name: team.name, memberType: member.type, memberId: member.id },
      },
      async () => {
        await this.db.teamMember.deleteMany({
          where: { teamId: id, actorType: member.type, actorId: member.id },
        });
        return this.view(
          await this.db.team.findUnique({ where: { id }, include: { members: true } }),
        );
      },
    );
  }

  /**
   * False when unknown or another organisation's. Refused (409) while a pool lists the team, an
   * app belongs to it or a usable key is limited to it: removing the team would quietly open
   * those devices and apps to the whole organisation, and widen the key.
   */
  async delete(orgId: string, id: string): Promise<boolean> {
    const team = await this.db.team.findFirst({ where: { id, organizationId: orgId } });
    if (!team) return false;
    await audited(
      this.audit,
      { orgId, action: 'team.delete', target: { type: 'team', id }, detail: { name: team.name } },
      async () => {
        const now = new Date();
        const [pools, apps, keys] = await Promise.all([
          this.db.devicePoolMember.count({ where: { actorType: 'team', actorId: id } }),
          this.db.libraryApp.count({ where: { teamId: id } }),
          this.db.apiKey.count({
            where: {
              teamId: id,
              revokedAt: null,
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
          }),
        ]);
        if (pools || apps || keys) {
          throw new TeamError(
            409,
            'team_in_use',
            `team ${team.name} is still listed on ${pools} pool(s) and has ${apps} app(s) and ${keys} key(s); move or remove them first`,
            { pools, apps, keys },
          );
        }
        await this.db.$transaction([
          // Revoked or expired keys keep their row for the record, without the team.
          this.db.apiKey.updateMany({ where: { teamId: id }, data: { teamId: null } }),
          this.db.team.delete({ where: { id } }),
        ]);
      },
    );
    return true;
  }

  /** Every member is a user or service account of the organisation. */
  private async checkMembers(orgId: string, members: TeamMemberRef[]): Promise<void> {
    const ids = (type: string) => members.filter((m) => m.type === type).map((m) => m.id);
    const users = ids('user');
    const accounts = ids('service_account');
    const missing: string[] = [];
    if (users.length) {
      const rows = await this.db.membership.findMany({
        where: { organizationId: orgId, userId: { in: users } },
        select: { userId: true },
      });
      const found = new Set(rows.map((r: any) => r.userId));
      missing.push(...users.filter((u) => !found.has(u)).map((u) => `user:${u}`));
    }
    if (accounts.length) {
      const rows = await this.db.serviceAccount.findMany({
        where: { organizationId: orgId, id: { in: accounts } },
        select: { id: true },
      });
      const found = new Set(rows.map((r: any) => r.id));
      missing.push(...accounts.filter((a) => !found.has(a)).map((a) => `service_account:${a}`));
    }
    if (missing.length) {
      throw new TeamError(400, 'unknown_member', `unknown members: ${missing.join(', ')}`, {
        members: missing,
      });
    }
  }
}
