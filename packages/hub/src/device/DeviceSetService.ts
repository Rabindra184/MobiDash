import { audited, NO_AUDIT, type AuditSink } from '../audit/AuditService';
import { poolAllows } from '../teams/access';
import {
  PoolAccessError,
  SelectorError,
  type DeviceSelectors,
  type SelectionCheck,
} from './selection';

/**
 * Device pools and groups of one organisation (docs/adr/0020). Both are named sets of devices by
 * udid; a pool also lists the users and service accounts its devices may be granted to, and a
 * device is in at most one pool. Who may be granted what is decided in the lease query; this
 * service only keeps the sets and refuses requests that could never be served.
 */
export type DeviceSetKind = 'pool' | 'group';

export interface PoolMember {
  /** `team`: every member of that team of the organisation (ADR-0038). */
  type: 'user' | 'service_account' | 'bootstrap' | 'team';
  id: string;
}

export interface DeviceSetView {
  id: string;
  name: string;
  description: string | null;
  /** Udids, sorted. */
  devices: string[];
  /** Pools only. */
  members?: PoolMember[];
  createdAt: string;
  updatedAt: string;
}

export interface DeviceSetInput {
  name?: unknown;
  description?: unknown;
  devices?: unknown;
  members?: unknown;
}

export class DeviceSetError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'DeviceSetError';
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_DEVICES = 1000;
const MAX_MEMBERS = 500;
const MAX_DESCRIPTION = 500;
const MEMBER_TYPES = new Set(['user', 'service_account', 'bootstrap', 'team']);

const invalid = (message: string) => new DeviceSetError(400, 'invalid_request', message);

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown })?.code === 'P2002';
}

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

function parseDevices(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_DEVICES ||
    !value.every((u) => typeof u === 'string' && u !== '' && u.length <= 256)
  ) {
    throw invalid(`devices must be an array of at most ${MAX_DEVICES} udids`);
  }
  return [...new Set(value as string[])].sort();
}

function parseMembers(value: unknown): PoolMember[] {
  if (!Array.isArray(value) || value.length > MAX_MEMBERS) {
    throw invalid(`members must be an array of at most ${MAX_MEMBERS} { type, id } objects`);
  }
  const seen = new Map<string, PoolMember>();
  for (const m of value) {
    if (
      typeof m !== 'object' ||
      m === null ||
      !MEMBER_TYPES.has((m as any).type) ||
      typeof (m as any).id !== 'string' ||
      (m as any).id === ''
    ) {
      throw invalid('each member must be { type: user | service_account | bootstrap | team, id }');
    }
    const member = { type: (m as any).type, id: (m as any).id } as PoolMember;
    seen.set(`${member.type}:${member.id}`, member);
  }
  return [...seen.values()];
}

export class DeviceSetService implements SelectionCheck {
  constructor(
    private readonly db: any,
    private readonly audit: AuditSink = NO_AUDIT,
  ) {}

  private sets(kind: DeviceSetKind) {
    return kind === 'pool' ? this.db.devicePool : this.db.deviceGroup;
  }

  private include(kind: DeviceSetKind) {
    return kind === 'pool'
      ? { devices: { select: { udid: true } }, members: true }
      : { devices: { select: { udid: true } } };
  }

  private view(kind: DeviceSetKind, row: any): DeviceSetView {
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      devices: row.devices.map((d: any) => d.udid).sort(),
      ...(kind === 'pool' && {
        members: row.members
          .map((m: any) => ({ type: m.actorType, id: m.actorId }))
          .sort((a: PoolMember, b: PoolMember) =>
            `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`),
          ),
      }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async list(orgId: string, kind: DeviceSetKind): Promise<DeviceSetView[]> {
    const rows = await this.sets(kind).findMany({
      where: { organizationId: orgId },
      include: this.include(kind),
      orderBy: { name: 'asc' },
    });
    return rows.map((r: any) => this.view(kind, r));
  }

  /** Null when unknown or another organisation's. */
  async get(orgId: string, kind: DeviceSetKind, id: string): Promise<DeviceSetView | null> {
    const row = await this.sets(kind).findFirst({
      where: { id, organizationId: orgId },
      include: this.include(kind),
    });
    return row ? this.view(kind, row) : null;
  }

  async create(orgId: string, kind: DeviceSetKind, input: DeviceSetInput): Promise<DeviceSetView> {
    const name = parseName(input.name);
    return audited(
      this.audit,
      { orgId, action: `${kind}.create`, target: { type: kind, id: name }, detail: { name } },
      async () => {
        const description =
          input.description === undefined ? null : parseDescription(input.description);
        const devices = input.devices === undefined ? [] : parseDevices(input.devices);
        const members =
          kind === 'pool' && input.members !== undefined ? parseMembers(input.members) : [];
        if (kind === 'group' && input.members !== undefined) {
          throw invalid('groups have no members; only pools restrict who may use devices');
        }
        await this.checkDevices(orgId, kind, devices);
        await this.checkMembers(orgId, members);
        try {
          const id = await this.db.$transaction(async (tx: any) => {
            const created = await (kind === 'pool' ? tx.devicePool : tx.deviceGroup).create({
              data: { organizationId: orgId, name, description },
            });
            await this.writeDevices(tx, kind, orgId, created.id, devices);
            if (kind === 'pool') await this.writeMembers(tx, created.id, members);
            return created.id as string;
          });
          return (await this.get(orgId, kind, id))!;
        } catch (err) {
          throw this.conflict(err, name);
        }
      },
      (view) => ({
        target: { type: kind, id: view.id },
        detail: {
          name: view.name,
          devices: view.devices.length,
          members: view.members?.length ?? 0,
        },
      }),
    );
  }

  /** Replaces each field given; leaves the others. Null when unknown or another organisation's. */
  async update(
    orgId: string,
    kind: DeviceSetKind,
    id: string,
    input: DeviceSetInput,
  ): Promise<DeviceSetView | null> {
    const existing = await this.sets(kind).findFirst({ where: { id, organizationId: orgId } });
    if (!existing) return null;
    return audited(
      this.audit,
      {
        orgId,
        action: `${kind}.update`,
        target: { type: kind, id },
        detail: { name: existing.name },
      },
      async () => {
        const name = input.name === undefined ? undefined : parseName(input.name);
        const description =
          input.description === undefined ? undefined : parseDescription(input.description);
        const devices = input.devices === undefined ? undefined : parseDevices(input.devices);
        if (kind === 'group' && input.members !== undefined) {
          throw invalid('groups have no members; only pools restrict who may use devices');
        }
        const members = input.members === undefined ? undefined : parseMembers(input.members);
        if (devices) await this.checkDevices(orgId, kind, devices, id);
        if (members) await this.checkMembers(orgId, members);
        try {
          await this.db.$transaction(async (tx: any) => {
            const sets = kind === 'pool' ? tx.devicePool : tx.deviceGroup;
            // Always touched, so `updatedAt` moves when only the devices or members change.
            await sets.update({
              where: { id },
              data: {
                ...(name !== undefined && { name }),
                ...(description !== undefined && { description }),
                updatedAt: new Date(),
              },
            });
            if (devices) {
              await (kind === 'pool' ? tx.devicePoolDevice : tx.deviceGroupDevice).deleteMany({
                where: kind === 'pool' ? { poolId: id } : { groupId: id },
              });
              await this.writeDevices(tx, kind, orgId, id, devices);
            }
            if (members) {
              await tx.devicePoolMember.deleteMany({ where: { poolId: id } });
              await this.writeMembers(tx, id, members);
            }
          });
        } catch (err) {
          throw this.conflict(err, name ?? existing.name);
        }
        return (await this.get(orgId, kind, id))!;
      },
      (view) => ({
        detail: {
          name: view.name,
          devices: view.devices.length,
          members: view.members?.length ?? 0,
        },
      }),
    );
  }

  /** False when unknown or another organisation's. Its devices become unrestricted. */
  async delete(orgId: string, kind: DeviceSetKind, id: string): Promise<boolean> {
    const existing = await this.sets(kind).findFirst({ where: { id, organizationId: orgId } });
    if (!existing) return false;
    await audited(
      this.audit,
      {
        orgId,
        action: `${kind}.delete`,
        target: { type: kind, id },
        detail: { name: existing.name },
      },
      () => this.sets(kind).deleteMany({ where: { id, organizationId: orgId } }),
    );
    return true;
  }

  /** Pool and group names of each udid of the organisation, for the device list. */
  async membershipOf(
    orgId: string,
    udids: string[],
  ): Promise<Map<string, { pool: string | null; groups: string[] }>> {
    const out = new Map<string, { pool: string | null; groups: string[] }>();
    if (udids.length === 0) return out;
    const entry = (udid: string) => {
      let e = out.get(udid);
      if (!e) out.set(udid, (e = { pool: null, groups: [] }));
      return e;
    };
    const pooled = await this.db.devicePoolDevice.findMany({
      where: { organizationId: orgId, udid: { in: udids } },
      select: { udid: true, pool: { select: { name: true } } },
    });
    for (const p of pooled) entry(p.udid).pool = p.pool.name;
    const grouped = await this.db.deviceGroupDevice.findMany({
      where: { organizationId: orgId, udid: { in: udids } },
      select: { udid: true, group: { select: { name: true } } },
      orderBy: { group: { name: 'asc' } },
    });
    for (const g of grouped) entry(g.udid).groups.push(g.group.name);
    return out;
  }

  /**
   * SelectionCheck: the named group, pool and team exist, and the creator may use them. A key
   * limited to a team (`keyTeam`) is held to that team: naming another is refused. Returns the
   * team's id, which the request is then stored with.
   */
  async check(
    orgId: string,
    creator: { type: string; id: string },
    selectors: DeviceSelectors,
    keyTeam?: string | null,
  ): Promise<{ teamId?: string }> {
    if (selectors.group !== undefined) {
      const group = await this.db.deviceGroup.findFirst({
        where: { organizationId: orgId, name: selectors.group },
        select: { id: true },
      });
      if (!group) throw new SelectorError(`unknown device group: ${selectors.group}`);
    }
    let teamId: string | undefined;
    const teamRef = selectors.team ?? keyTeam ?? undefined;
    if (teamRef !== undefined) {
      const team = await this.db.team.findFirst({
        where: { organizationId: orgId, OR: [{ id: teamRef }, { name: teamRef }] },
        select: { id: true, name: true },
      });
      if (!team) throw new SelectorError(`unknown team: ${teamRef}`);
      if (keyTeam && team.id !== keyTeam) {
        throw new PoolAccessError('this API key is limited to another team');
      }
      const member = await this.db.teamMember.findFirst({
        where: { teamId: team.id, actorType: creator.type, actorId: creator.id },
        select: { teamId: true },
      });
      if (!member) throw new PoolAccessError(`you are not a member of team ${team.name}`);
      teamId = team.id;
    }
    if (selectors.pool !== undefined) {
      const pool = await this.db.devicePool.findFirst({
        where: { organizationId: orgId, name: selectors.pool },
        select: { id: true },
      });
      if (!pool) throw new SelectorError(`unknown device pool: ${selectors.pool}`);
      const [allowed] = await this.db.$queryRawUnsafe(
        `SELECT ${poolAllows('$1', '$2', '$3', '$4')} AS ok`,
        pool.id,
        creator.type,
        creator.id,
        teamId ?? null,
      );
      if (!allowed?.ok) {
        throw new PoolAccessError(`you are not a member of device pool ${selectors.pool}`);
      }
    }
    return teamId ? { teamId } : {};
  }

  private async writeDevices(
    tx: any,
    kind: DeviceSetKind,
    orgId: string,
    setId: string,
    udids: string[],
  ): Promise<void> {
    if (udids.length === 0) return;
    if (kind === 'pool') {
      await tx.devicePoolDevice.createMany({
        data: udids.map((udid) => ({ organizationId: orgId, udid, poolId: setId })),
      });
    } else {
      await tx.deviceGroupDevice.createMany({
        data: udids.map((udid) => ({ organizationId: orgId, udid, groupId: setId })),
      });
    }
  }

  private async writeMembers(tx: any, poolId: string, members: PoolMember[]): Promise<void> {
    if (members.length === 0) return;
    await tx.devicePoolMember.createMany({
      data: members.map((m) => ({ poolId, actorType: m.type, actorId: m.id })),
    });
  }

  /** Every udid is a device of the organisation; for a pool, none is in another pool. */
  private async checkDevices(
    orgId: string,
    kind: DeviceSetKind,
    udids: string[],
    setId?: string,
  ): Promise<void> {
    if (udids.length === 0) return;
    const known = await this.db.device.findMany({
      where: { organizationId: orgId, udid: { in: udids } },
      select: { udid: true },
      distinct: ['udid'],
    });
    const found = new Set(known.map((d: any) => d.udid));
    const unknown = udids.filter((u) => !found.has(u));
    if (unknown.length) {
      // Another organisation's device is as unknown as one that does not exist.
      throw new DeviceSetError(400, 'unknown_device', `unknown devices: ${unknown.join(', ')}`, {
        devices: unknown,
      });
    }
    if (kind !== 'pool') return;
    const elsewhere = await this.db.devicePoolDevice.findMany({
      where: {
        organizationId: orgId,
        udid: { in: udids },
        ...(setId !== undefined && { poolId: { not: setId } }),
      },
      select: { udid: true },
    });
    if (elsewhere.length) {
      const taken = elsewhere.map((d: any) => d.udid).sort();
      throw new DeviceSetError(
        409,
        'device_in_another_pool',
        `already in another pool: ${taken.join(', ')}`,
        { devices: taken },
      );
    }
  }

  private async checkMembers(orgId: string, members: PoolMember[]): Promise<void> {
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
    const teams = ids('team');
    if (teams.length) {
      const rows = await this.db.team.findMany({
        where: { organizationId: orgId, id: { in: teams } },
        select: { id: true },
      });
      const found = new Set(rows.map((r: any) => r.id));
      missing.push(...teams.filter((t) => !found.has(t)).map((t) => `team:${t}`));
    }
    missing.push(
      ...ids('bootstrap')
        .filter((b) => b !== 'bootstrap')
        .map((b) => `bootstrap:${b}`),
    );
    if (missing.length) {
      throw new DeviceSetError(400, 'unknown_member', `unknown members: ${missing.join(', ')}`, {
        members: missing,
      });
    }
  }

  /** A unique violation is a taken name, or (pools) a device already in another pool. */
  private conflict(err: unknown, name: string): unknown {
    if (!isUniqueViolation(err)) return err;
    const target = String((err as any)?.meta?.target ?? '');
    if (target.includes('udid')) {
      return new DeviceSetError(
        409,
        'device_in_another_pool',
        'a device is already in another pool',
      );
    }
    return new DeviceSetError(409, 'name_taken', `the name ${name} is taken`);
  }
}
