/**
 * Per-organisation Microsoft Entra settings (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md).
 *
 * The client secret is sealed with the organisation as associated data (`ai/secrets.ts`, the same
 * handling as an AI key) and never returned or audited: a view carries only its last four
 * characters. A changed tenant, client id, secret or role map drops the successful test and turns
 * SSO off, so what was tested is always what is enabled. Local passwords, the session maximum and
 * the API-key maximum change nothing a test sign-in shows, and keep it.
 */
import { discover, type Discovered } from './genericOidc';
import { idpUrlProblem } from './guardedHttp';
import { createLogger } from '@xenon-device-management/core';
import { actorOf } from '../audit/context';
import { audited, type AuditSink } from '../audit/AuditService';
import type { Principal } from '../auth/principal';
import { SecretsUnavailable, type Secrets } from '../ai/secrets';
import { ENTRA_AUTHORITY, SsoError, tenantGuid } from './oidc';
import {
  localPasswordsAllowed,
  passwordsOff,
  revokePasswordSessionsInOrg,
  usableBreakGlassWhere,
} from './localPasswords';
import type { SsoRole } from './roles';

export { localPasswordsAllowed } from './localPasswords';

const log = createLogger('SsoConfigService');

export type SsoConfigErrorCode =
  | 'not_https'
  | 'bad_tenant'
  | 'tenant_taken'
  | 'not_tested'
  | 'no_break_glass'
  | 'discovery_failed'
  | 'bad_input'
  | 'secrets_unavailable'
  | 'not_configured'
  | 'bad_issuer';

export class SsoConfigError extends Error {
  constructor(readonly code: SsoConfigErrorCode) {
    super(code);
    this.name = 'SsoConfigError';
  }
}

export type SsoProvider = 'entra' | 'oidc';

export interface SsoConfigRow {
  organizationId: string;
  provider?: SsoProvider;
  /** Entra: the tenant GUID. oidc: the issuer URL. */
  tenantId: string;
  rolesClaim?: string;
  displayName?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  jwksUri?: string | null;
  clientId: string;
  clientSecretEnc: string;
  clientSecretHint: string | null;
  roleMap: Record<string, SsoRole>;
  enabled: boolean;
  localPasswords: boolean;
  sessionMaxMinutes: number;
  apiKeyMaxDays: number;
  testedAt: Date | null;
}

export interface SsoConfigView {
  provider: SsoProvider;
  /** Entra only (null for oidc). */
  tenantId: string | null;
  /** oidc only (null for Entra). */
  issuer: string | null;
  rolesClaim: string;
  displayName: string | null;
  clientId: string;
  clientSecretHint: string | null;
  roleMap: Record<string, SsoRole>;
  enabled: boolean;
  localPasswords: boolean;
  sessionMaxMinutes: number;
  apiKeyMaxDays: number;
  testedAt: string | null;
  updatedAt: string | null;
  /** What to register in Entra: built from XENON_PUBLIC_URL; null while it is unset. */
  redirectUri: string | null;
}

export interface SsoConfigInput {
  /** `entra` when omitted. */
  provider?: SsoProvider;
  /** Entra: the directory (tenant) id. */
  tenantId?: string;
  /** oidc: the issuer URL, exactly as the provider's discovery document states it. */
  issuer?: string;
  /** oidc: the ID token claim with role values; `roles` when omitted. */
  rolesClaim?: string;
  /** oidc: the sign-in button's name for the provider. */
  displayName?: string;
  clientId: string;
  /** Omitted: the stored secret stays (only while the tenant is unchanged). */
  clientSecret?: string;
  roleMap: Record<string, SsoRole>;
  localPasswords: boolean;
  sessionMaxMinutes: number;
  apiKeyMaxDays: number;
}

const ROLES: readonly string[] = ['org_admin', 'engineer', 'viewer'];
/** Every session ends after 7 days (`UserSessionService`), so a longer maximum would mean nothing. */
export const SESSION_MAX_MINUTES = 7 * 24 * 60;

/** Appended to `XENON_PUBLIC_URL`, never to anything read from a request. */
export const SSO_CALLBACK_PATH = '/xenon/api/v1/auth/sso/callback';

/** The callback Entra must be told about: the public URL's, or null while there is none. */
export function ssoRedirectUri(publicUrl: string | null | undefined): string | null {
  const base = (publicUrl ?? '').trim().replace(/\/+$/, '');
  return base ? `${base}${SSO_CALLBACK_PATH}` : null;
}
const SECRET_MIN = 8;
const SECRET_MAX = 512;
const DISCOVERY_TIMEOUT_MS = 10_000;

function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')
  );
}

/** SSO needs an `https://` public URL, or plain http on a local host for development. */
export function isSecurePublicUrl(publicUrl: string | null | undefined): boolean {
  try {
    const u = new URL(publicUrl ?? '');
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHost(u.hostname));
  } catch {
    return false;
  }
}

/**
 * The boot warning for an organisation that turned local passwords off while the Hub cannot offer
 * Entra sign-in (its public URL is not https, nor plain http on a local host): `start` and
 * `options` refuse, so only its break-glass admins can sign in there. Null when there is none.
 */
export async function ssoOnlyWithoutHttpsWarning(
  db: any,
  publicUrl: string | null | undefined,
): Promise<string | null> {
  if (isSecurePublicUrl(publicUrl)) return null;
  const rows: Array<{ organization: { slug: string } }> = await db.ssoConfig.findMany({
    where: { enabled: true, localPasswords: false },
    select: { organization: { select: { slug: true } } },
    orderBy: { organizationId: 'asc' },
    take: 20,
  });
  if (rows.length === 0) return null;
  const slugs = rows.map((r) => r.organization.slug).join(', ');
  return (
    `Single sign-on is on with local passwords off in ${slugs}, but XENON_PUBLIC_URL is not ` +
    'https: sign-in with Microsoft is refused, so only break-glass admins can sign in there. ' +
    'Set XENON_PUBLIC_URL to the https address people use and restart the Hub.'
  );
}

/** Local passwords go off only while a break-glass admin can still sign in with one. */
async function requireBreakGlass(db: any, orgId: string): Promise<void> {
  const n = await db.membership.count({ where: usableBreakGlassWhere(orgId) });
  if (n === 0) throw new SsoConfigError('no_break_glass');
}

/** The same groups mapped to the same roles, in any order. */
function sameRoleMap(a: unknown, b: Record<string, SsoRole>): boolean {
  if (!a || typeof a !== 'object') return false;
  const stored = a as Record<string, unknown>;
  const keys = Object.keys(b);
  return (
    Object.keys(stored).length === keys.length && keys.every((group) => stored[group] === b[group])
  );
}

async function lockOrganization(tx: any, orgId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
}

export class SsoConfigService {
  constructor(
    private readonly db: any,
    private readonly secrets: Secrets,
    private readonly publicUrl: string | null,
    private readonly audit?: AuditSink,
    private readonly fetchFn: typeof fetch = fetch,
    /** Tests point this at a fake; the real authority otherwise. */
    private readonly authorityBase: string = ENTRA_AUTHORITY,
    /**
     * Told the password sessions ended by turning local passwords off, once that committed:
     * the Hub closes their live event streams at once (`Revocation.forSessions`).
     */
    private readonly onSessionsRevoked: (sessionIds: string[]) => void = () => undefined,
    /** `XENON_SSO_ALLOW_PRIVATE`: a generic provider may be at a loopback or private address. */
    private readonly allowPrivate = false,
  ) {}

  /** The change is committed: a failure to close connections is logged, never thrown. */
  private sessionsRevoked(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    try {
      this.onSessionsRevoked(sessionIds);
    } catch (err) {
      log.error(`Could not close the connections of ended sessions: ${(err as Error)?.message}`);
    }
  }

  /** The redirect URI to register, also before any settings are saved. */
  redirectUri(): string | null {
    return ssoRedirectUri(this.publicUrl);
  }

  async get(orgId: string): Promise<SsoConfigView | null> {
    const row = await this.db.ssoConfig.findUnique({ where: { organizationId: orgId } });
    return row ? this.view(row) : null;
  }

  async save(orgId: string, principal: Principal, input: SsoConfigInput): Promise<SsoConfigView> {
    this.requireHttps();
    const provider: SsoProvider = input.provider ?? 'entra';
    if (provider !== 'entra' && provider !== 'oidc') throw new SsoConfigError('bad_input');
    let tenantId: string;
    if (provider === 'entra') {
      try {
        tenantId = tenantGuid(input.tenantId as string).toLowerCase();
      } catch (err) {
        if (err instanceof SsoError) throw new SsoConfigError('bad_tenant');
        throw err;
      }
    } else {
      // Kept exactly as typed: the token's `iss` must equal it, trailing slash and all.
      if (
        typeof input.issuer !== 'string' ||
        idpUrlProblem(input.issuer, this.allowPrivate, true)
      ) {
        throw new SsoConfigError('bad_issuer');
      }
      tenantId = input.issuer;
    }
    const rolesClaim =
      provider === 'oidc' && typeof input.rolesClaim === 'string' && input.rolesClaim.trim()
        ? input.rolesClaim.trim()
        : 'roles';
    if (rolesClaim.length > 100 || !/^[\w.:/-]+$/.test(rolesClaim)) {
      throw new SsoConfigError('bad_input');
    }
    const displayName =
      provider === 'oidc' && typeof input.displayName === 'string' && input.displayName.trim()
        ? input.displayName.trim().slice(0, 60)
        : null;
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
    if (!clientId || clientId.length > 200) throw new SsoConfigError('bad_input');
    this.checkLimits(input);
    const roleMap = this.checkRoleMap(input.roleMap);

    const existing = await this.db.ssoConfig.findUnique({ where: { organizationId: orgId } });
    const taken = await this.db.ssoConfig.findUnique({ where: { tenantId } });
    if (taken && taken.organizationId !== orgId) throw new SsoConfigError('tenant_taken');

    const typed = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
    if (typed && (typed.length < SECRET_MIN || typed.length > SECRET_MAX || /\s/.test(typed))) {
      throw new SsoConfigError('bad_input');
    }
    // A stored secret belongs to the tenant it was saved for.
    const tenantChanged = !!existing && existing.tenantId !== tenantId;
    if (!typed && (!existing || tenantChanged)) throw new SsoConfigError('bad_input');

    // Checked again under the organisation's lock when written; this answers before the fetch.
    if (input.localPasswords === false) await requireBreakGlass(this.db, orgId);
    const endpoints =
      provider === 'entra' ? await this.discover(tenantId) : await this.discoverIssuer(tenantId);

    const secretChanged = !!typed;
    // What a test sign-in showed holds only for exactly these settings.
    const clearTest =
      !existing ||
      tenantChanged ||
      secretChanged ||
      (existing.provider ?? 'entra') !== provider ||
      (existing.rolesClaim ?? 'roles') !== rolesClaim ||
      existing.clientId !== clientId ||
      !sameRoleMap(existing.roleMap, roleMap);
    const sealed = typed ? this.seal(typed, orgId) : null;
    const data = {
      provider,
      rolesClaim,
      displayName,
      authorizationEndpoint: endpoints?.authorizationEndpoint ?? null,
      tokenEndpoint: endpoints?.tokenEndpoint ?? null,
      jwksUri: endpoints?.jwksUri ?? null,
      tenantId,
      clientId,
      roleMap,
      localPasswords: input.localPasswords,
      sessionMaxMinutes: input.sessionMaxMinutes,
      apiKeyMaxDays: input.apiKeyMaxDays,
      updatedBy: principal.actor.id,
      ...(sealed ? { clientSecretEnc: sealed, clientSecretHint: typed.slice(-4) } : {}),
      ...(clearTest ? { testedAt: null, enabled: false } : {}),
    };
    let revoked: string[] = [];
    const row = await audited(
      this.audit,
      {
        orgId,
        action: 'sso.update',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        // Never the secret: what happened to it, and the non-secret choices.
        detail: {
          provider,
          tenantId,
          clientId,
          secret: secretChanged ? 'set' : 'unchanged',
          localPasswords: input.localPasswords,
          sessionMaxMinutes: input.sessionMaxMinutes,
          apiKeyMaxDays: input.apiKeyMaxDays,
          roleMappings: Object.keys(roleMap).length,
        },
      },
      () =>
        this.db.$transaction(async (tx: any) => {
          // The same lock UserService takes to change who is break-glass, so the check holds.
          await lockOrganization(tx, orgId);
          if (input.localPasswords === false) await requireBreakGlass(tx, orgId);
          const written = existing
            ? await tx.ssoConfig.update({ where: { organizationId: orgId }, data })
            : await tx.ssoConfig.create({
                data: { organizationId: orgId, ...data, clientSecretEnc: sealed! },
              });
          // Turning local passwords off while SSO is on ends the password sessions it now forbids.
          if (passwordsOff(written)) revoked = await revokePasswordSessionsInOrg(tx, orgId);
          return written;
        }),
    ).catch((err: any) => {
      // The tenant's unique index decides a race between two organisations.
      if (err?.code === 'P2002') throw new SsoConfigError('tenant_taken');
      throw err;
    });
    this.sessionsRevoked(revoked);
    return this.view(row);
  }

  async enable(orgId: string, principal: Principal): Promise<void> {
    const row = await this.db.ssoConfig.findUnique({ where: { organizationId: orgId } });
    if (!row) throw new SsoConfigError('not_configured');
    if (!row.testedAt) throw new SsoConfigError('not_tested');
    this.requireHttps();
    let revoked: string[] = [];
    await audited(
      this.audit,
      {
        orgId,
        action: 'sso.enable',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        detail: { tenantId: row.tenantId },
      },
      () =>
        this.db.$transaction(async (tx: any) => {
          await lockOrganization(tx, orgId);
          const current = await tx.ssoConfig.findUnique({ where: { organizationId: orgId } });
          // Deleted (the organisation removed) since the read above.
          if (!current) throw new SsoConfigError('not_configured');
          // The break-glass account may have been removed since the setting was saved.
          if (!current.localPasswords) await requireBreakGlass(tx, orgId);
          const written = await tx.ssoConfig.update({
            where: { organizationId: orgId },
            data: { enabled: true, updatedBy: principal.actor.id },
          });
          if (passwordsOff(written)) revoked = await revokePasswordSessionsInOrg(tx, orgId);
        }),
    );
    this.sessionsRevoked(revoked);
  }

  /** Whether the user may use a local password in the organisation (break-glass when it is off). */
  localPasswordsAllowed(orgId: string, userId: string): Promise<boolean> {
    return localPasswordsAllowed(this.db, orgId, userId);
  }

  async disable(orgId: string, principal: Principal): Promise<void> {
    const row = await this.db.ssoConfig.findUnique({ where: { organizationId: orgId } });
    if (!row) throw new SsoConfigError('not_configured');
    await audited(
      this.audit,
      {
        orgId,
        action: 'sso.disable',
        actor: actorOf(principal),
        target: { type: 'organization', id: orgId },
        detail: { tenantId: row.tenantId },
      },
      () =>
        this.db.ssoConfig.update({
          where: { organizationId: orgId },
          data: { enabled: false, updatedBy: principal.actor.id },
        }),
    );
  }

  /** The sign-in page names an organisation by slug; nothing but its SSO row is returned. */
  async findByOrgSlug(slug: string): Promise<{ orgId: string; config: SsoConfigRow } | null> {
    // The slug is typed into links: `?org=Acme` finds `acme`. Slugs are unique, so one row at most.
    const org = await this.db.organization.findFirst({
      where: { slug: { equals: slug, mode: 'insensitive' } },
      select: { id: true, ssoConfig: true },
    });
    if (!org?.ssoConfig) return null;
    return { orgId: org.id, config: org.ssoConfig as SsoConfigRow };
  }

  /** The plain client secret, for the token exchange only. */
  async secretFor(orgId: string): Promise<string> {
    const row = await this.db.ssoConfig.findUnique({ where: { organizationId: orgId } });
    if (!row) throw new SsoConfigError('not_configured');
    return this.secrets.open(row.clientSecretEnc, orgId);
  }

  /** Records a successful test sign-in. */
  async markTested(orgId: string): Promise<void> {
    await this.db.ssoConfig.update({
      where: { organizationId: orgId },
      data: { testedAt: new Date() },
    });
  }

  private view(row: any): SsoConfigView {
    const provider: SsoProvider = row.provider === 'oidc' ? 'oidc' : 'entra';
    return {
      provider,
      tenantId: provider === 'entra' ? row.tenantId : null,
      issuer: provider === 'oidc' ? row.tenantId : null,
      rolesClaim: row.rolesClaim ?? 'roles',
      displayName: row.displayName ?? null,
      clientId: row.clientId,
      clientSecretHint: row.clientSecretHint ?? null,
      roleMap: row.roleMap as Record<string, SsoRole>,
      enabled: row.enabled,
      localPasswords: row.localPasswords,
      sessionMaxMinutes: row.sessionMaxMinutes,
      apiKeyMaxDays: row.apiKeyMaxDays,
      testedAt: row.testedAt ? new Date(row.testedAt).toISOString() : null,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      redirectUri: this.redirectUri(),
    };
  }

  private requireHttps(): void {
    if (!isSecurePublicUrl(this.publicUrl)) throw new SsoConfigError('not_https');
  }

  private checkLimits(i: SsoConfigInput): void {
    const int = (n: unknown, min: number, max: number) =>
      Number.isInteger(n) && (n as number) >= min && (n as number) <= max;
    if (
      typeof i.localPasswords !== 'boolean' ||
      !int(i.sessionMaxMinutes, 5, SESSION_MAX_MINUTES) ||
      !int(i.apiKeyMaxDays, 1, 3650)
    ) {
      throw new SsoConfigError('bad_input');
    }
  }

  private checkRoleMap(map: unknown): Record<string, SsoRole> {
    if (!map || typeof map !== 'object' || Array.isArray(map))
      throw new SsoConfigError('bad_input');
    const out: Record<string, SsoRole> = {};
    for (const [group, role] of Object.entries(map)) {
      if (!group || group.length > 200 || typeof role !== 'string' || !ROLES.includes(role)) {
        throw new SsoConfigError('bad_input');
      }
      out[group] = role as SsoRole;
    }
    return out;
  }

  private seal(secret: string, orgId: string): string {
    try {
      return this.secrets.seal(secret, orgId);
    } catch (err) {
      if (err instanceof SecretsUnavailable) throw new SsoConfigError('secrets_unavailable');
      throw err;
    }
  }

  /** A generic provider's discovery document, through the guard (ADR-0054). */
  private async discoverIssuer(issuer: string): Promise<Discovered> {
    try {
      return await discover(issuer, this.allowPrivate);
    } catch (err) {
      if (err instanceof SsoError && err.code === 'bad_issuer')
        throw new SsoConfigError('bad_issuer');
      throw new SsoConfigError('discovery_failed');
    }
  }

  /** One fetch of the tenant's discovery document; no redirects, and its issuer must be the tenant's. */
  private async discover(tenantId: string): Promise<null> {
    try {
      const res = await this.fetchFn(
        `${this.authorityBase}/${tenantId}/v2.0/.well-known/openid-configuration`,
        { redirect: 'error', signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) },
      );
      if (!res.ok) throw new Error('status');
      const doc: any = await res.json();
      if (doc?.issuer !== `${ENTRA_AUTHORITY}/${tenantId}/v2.0`) throw new Error('issuer');
    } catch {
      throw new SsoConfigError('discovery_failed');
    }
    // Entra's endpoints come from the tenant GUID, never from the document.
    return null;
  }
}
