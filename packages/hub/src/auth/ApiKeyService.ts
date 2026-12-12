import type { AuditSink } from '../audit/AuditService';
import { createLogger } from '@xenon-device-management/core';
import type { KeyVerifier } from './PrincipalResolver';
import type { Permission, Principal, Role } from './principal';
import { randomToken, safeEqual, sha256Hex } from './secrets';

const log = createLogger('ApiKeyService');

/** A key's expiry breaks the organisation's rule for keys of SSO-managed users (400 on the route). */
export class ApiKeyExpiryError extends Error {
  constructor(readonly maxDays: number) {
    super(`API keys of users managed by single sign-on expire within ${maxDays} days`);
    this.name = 'ApiKeyExpiryError';
  }
}

export type Owner = { type: 'user' | 'service_account'; id: string };

/** A key as callers see it. Never carries the hash. */
export interface ApiKeyRecord {
  id: string;
  orgId: string;
  owner: Owner;
  name: string;
  prefix: string;
  scopes: Permission[] | 'all';
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  /** The one team the key is limited to (ADR-0038), or null. */
  teamId: string | null;
}

export interface CreateApiKeyInput {
  orgId: string;
  owner: Owner;
  name: string;
  scopes: Permission[] | 'all';
  expiresAt?: Date;
  /** Limit the key to this team; the caller has checked the owner is in it. */
  teamId?: string | null;
}

/** Stored in `api_keys.scopes` for a key created with scopes 'all' (the column is a plain array). */
export const ALL_SCOPES_MARKER = '*';

const PREFIX_LENGTH = 8;
const SECRET_LENGTH = 43; // 32 random bytes, base64url
const KEY_PREFIX = 'xk_';
const KEY_LENGTH = KEY_PREFIX.length + PREFIX_LENGTH + 1 + SECRET_LENGTH;
const KEY_SHAPE = /^[A-Za-z0-9_-]+$/;
const LAST_USED_INTERVAL_MS = 60_000;
const PREFIX_RETRIES = 5;
/** `sso_configs.api_key_max_days`'s default, for an SSO member whose organisation has no row. */
const DEFAULT_SSO_KEY_MAX_DAYS = 90;

function toScopes(stored: string[]): Permission[] | 'all' {
  return stored.includes(ALL_SCOPES_MARKER) ? 'all' : (stored as Permission[]);
}

function toRecord(row: any): ApiKeyRecord {
  return {
    id: row.id,
    orgId: row.organizationId,
    owner: { type: row.ownerType, id: row.ownerId },
    name: row.name,
    prefix: row.prefix,
    scopes: toScopes(row.scopes),
    expiresAt: row.expiresAt ?? null,
    revokedAt: row.revokedAt ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt,
    teamId: row.teamId ?? null,
  };
}

/** Splits `xk_<prefix>_<secret>` by position: the prefix itself may contain `_`. */
function parsePrefix(key: unknown): string | null {
  if (typeof key !== 'string' || key.length !== KEY_LENGTH || !key.startsWith(KEY_PREFIX)) {
    return null;
  }
  const prefix = key.slice(KEY_PREFIX.length, KEY_PREFIX.length + PREFIX_LENGTH);
  const sep = key[KEY_PREFIX.length + PREFIX_LENGTH];
  const secret = key.slice(KEY_PREFIX.length + PREFIX_LENGTH + 1);
  return sep === '_' && KEY_SHAPE.test(prefix) && KEY_SHAPE.test(secret) ? prefix : null;
}

/**
 * Scoped API keys, `xk_<prefix>_<secret>`. Only the SHA-256 of the whole key is stored and the
 * key is shown once, by `create`. Every verification reads the database, so a revocation or a
 * disabled owner takes effect on the next request; there is no cache.
 */
export class ApiKeyService implements KeyVerifier {
  private readonly lastTouched = new Map<string, number>();

  constructor(
    private readonly db: any,
    private readonly options: {
      /** Called after a key is revoked here (the Hub closes its open sockets); never throws. */
      onRevoke?: (keyId: string) => Promise<void> | void;
      audit?: AuditSink;
    } = {},
  ) {}

  async create(input: CreateApiKeyInput): Promise<{ key: string; record: ApiKeyRecord }> {
    const scopes = input.scopes === 'all' ? [ALL_SCOPES_MARKER] : input.scopes;
    const expiresAt = await this.effectiveExpiry(input);
    for (let attempt = 0; ; attempt++) {
      const prefix = randomToken(6); // 6 bytes, 8 base64url characters
      const key = `${KEY_PREFIX}${prefix}_${randomToken(32)}`;
      try {
        const row = await this.db.apiKey.create({
          data: {
            organizationId: input.orgId,
            ownerType: input.owner.type,
            ownerId: input.owner.id,
            prefix,
            hash: sha256Hex(key),
            scopes,
            name: input.name,
            expiresAt,
            teamId: input.teamId ?? null,
          },
        });
        await this.options.audit?.record({
          orgId: input.orgId,
          action: 'api_key.create',
          target: { type: 'api_key', id: row.id },
          detail: {
            name: input.name,
            ownerType: input.owner.type,
            ownerId: input.owner.id,
            scopes: input.scopes === 'all' ? 'all' : input.scopes.join(' '),
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            teamId: input.teamId ?? null,
          },
        });
        return { key, record: toRecord(row) };
      } catch (err: any) {
        if (err?.code === 'P2002' && attempt < PREFIX_RETRIES) continue; // prefix collision
        throw err;
      }
    }
  }

  /**
   * A user whose membership here is SSO-managed gets at most the organisation's `apiKeyMaxDays`
   * (removing them in Entra does not touch a key they made), whether or not SSO is on at the
   * moment: saving a new client secret turns it off until the next test, and a key made in that
   * window must not outlive the membership either. Without a settings row, the default 90 days.
   * Applies at creation only: a later change of the setting does not shorten keys that exist.
   */
  private async effectiveExpiry(input: CreateApiKeyInput): Promise<Date | null> {
    const requested = input.expiresAt ?? null;
    if (input.owner.type !== 'user') return requested;
    const [membership, config] = await Promise.all([
      this.db.membership.findUnique({
        where: {
          userId_organizationId: { userId: input.owner.id, organizationId: input.orgId },
        },
        select: { source: true },
      }),
      this.db.ssoConfig.findUnique({
        where: { organizationId: input.orgId },
        select: { apiKeyMaxDays: true },
      }),
    ]);
    if (membership?.source !== 'sso') return requested;
    const maxDays: number = config?.apiKeyMaxDays ?? DEFAULT_SSO_KEY_MAX_DAYS;
    const latest = new Date(Date.now() + maxDays * 24 * 60 * 60 * 1000);
    if (!requested) return latest;
    if (requested.getTime() > latest.getTime()) throw new ApiKeyExpiryError(maxDays);
    return requested;
  }

  /** `opts.touch` false: a background re-check, not a use (`last_used_at` stays). */
  async verify(key: string, opts: { touch?: boolean } = {}): Promise<Principal | null> {
    const prefix = parsePrefix(key);
    if (!prefix) return null;
    const row = await this.db.apiKey.findUnique({ where: { prefix } });
    if (!row || !safeEqual(sha256Hex(key), row.hash)) return null;
    const principal = await this.principalOf(row);
    if (principal && opts.touch !== false) this.touch(row);
    return principal;
  }

  /**
   * The principal of key `keyId` while it is live, by id, for a credential minted from the key (a
   * stream token) that must stop when the key does. Not a use of the key: `last_used_at` stays.
   */
  async verifyById(keyId: string): Promise<Principal | null> {
    if (typeof keyId !== 'string' || keyId.length === 0) return null;
    const row = await this.db.apiKey.findUnique({ where: { id: keyId } });
    return row ? this.principalOf(row) : null;
  }

  /** Null when the key is revoked or expired, or its owner is missing, disabled or foreign. */
  private async principalOf(row: any): Promise<Principal | null> {
    if (row.revokedAt || (row.expiresAt && row.expiresAt.getTime() <= Date.now())) return null;
    const owner = await this.resolveOwner(row);
    if (!owner) return null;
    return {
      orgId: row.organizationId,
      actor: { type: row.ownerType, id: row.ownerId },
      role: owner.role,
      platformAdmin: owner.platformAdmin,
      scopes: toScopes(row.scopes),
      keyId: row.id,
      ...(row.teamId ? { teamId: row.teamId } : {}),
      ...(row.expiresAt ? { credentialExpiresAt: row.expiresAt.getTime() } : {}),
      via: 'key',
    };
  }

  async list(orgId: string, owner?: Owner): Promise<ApiKeyRecord[]> {
    const rows = await this.db.apiKey.findMany({
      where: {
        organizationId: orgId,
        ...(owner ? { ownerType: owner.type, ownerId: owner.id } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toRecord);
  }

  /** True when the key existed in `orgId` and was live; revoking again returns false. */
  async revoke(orgId: string, id: string): Promise<boolean> {
    const { count } = await this.db.apiKey.updateMany({
      where: { id, organizationId: orgId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    this.lastTouched.delete(id);
    await this.options.audit?.record({
      orgId,
      action: 'api_key.revoke',
      target: { type: 'api_key', id },
      ...(count > 0 ? {} : { outcome: 'failure', reason: 'no live key with this id' }),
    });
    if (count > 0 && this.options.onRevoke) {
      try {
        await this.options.onRevoke(id);
      } catch (err) {
        log.warn(`Closing the connections of revoked key ${id} failed: ${(err as Error).message}`);
      }
    }
    return count > 0;
  }

  /** Whether any unrevoked, unexpired key belongs to an org admin or a platform admin. */
  async hasUsableAdminKey(): Promise<boolean> {
    const now = new Date();
    const pageSize = 100;
    let cursor: string | undefined;
    for (;;) {
      const rows: any[] = await this.db.apiKey.findMany({
        where: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const row of rows) {
        const owner = await this.resolveOwner(row);
        if (owner && (owner.platformAdmin || owner.role === 'org_admin')) return true;
      }
      if (rows.length < pageSize) return false;
      cursor = rows[rows.length - 1].id;
    }
  }

  /** The owner's role and platform flag, or null when the owner is missing, disabled or foreign. */
  private async resolveOwner(row: any): Promise<{ role: Role; platformAdmin: boolean } | null> {
    if (row.ownerType === 'user') {
      const user = await this.db.user.findUnique({ where: { id: row.ownerId } });
      if (!user || user.status !== 'active') return null;
      const membership = await this.db.membership.findUnique({
        where: {
          userId_organizationId: { userId: row.ownerId, organizationId: row.organizationId },
        },
      });
      if (!membership) return null;
      return { role: membership.role as Role, platformAdmin: !!user.platformAdmin };
    }
    if (row.ownerType === 'service_account') {
      const account = await this.db.serviceAccount.findUnique({ where: { id: row.ownerId } });
      if (!account || account.organizationId !== row.organizationId || account.disabledAt) {
        return null;
      }
      return { role: account.role as Role, platformAdmin: false };
    }
    return null;
  }

  /** Records use at most once a minute per key, in the background; failures are only logged. */
  private touch(row: any): void {
    const now = Date.now();
    const last = Math.max(this.lastTouched.get(row.id) ?? 0, row.lastUsedAt?.getTime() ?? 0);
    if (now - last < LAST_USED_INTERVAL_MS) return;
    this.lastTouched.set(row.id, now);
    this.db.apiKey
      .update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } })
      .catch((err: Error) =>
        log.warn(`Could not record use of API key ${row.prefix}: ${err.message}`),
      );
  }
}
