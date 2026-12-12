/**
 * Sign-in with Microsoft Entra (docs/superpowers/specs/2026-11-28-entra-sso-and-https-design.md):
 * `start` sends the browser to the organisation's tenant, `finish` handles the callback.
 *
 * The organisation is bound server-side at `start`, in an `sso_login_states` row keyed by the
 * SHA-256 of the random `state`; the row also holds the nonce, the PKCE verifier and the hash of a
 * binding secret that only the starting browser has (the `xenon_sso_bind` cookie), so a state
 * cannot be replayed, used after 10 minutes, or finished in another browser (login CSRF). Every
 * outcome after the binding check spends the row in the same transaction as the outcome's own
 * writes. The person is keyed on `(tenant, oid)`, never on an email address.
 */
import { normalizeAddress, type IpPolicy } from '../auth/ipAllowlist';
import {
  IdpKeySets,
  genericAuthorizeUrl,
  genericExchangeCode,
  verifyGenericIdToken,
} from './genericOidc';
import { createLogger } from '@xenon-device-management/core';
import { decodeJwt } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import type { AuditEventInput, AuditSink } from '../audit/AuditService';
import { ANONYMOUS_ACTOR } from '../audit/context';
import { normalizeEmail } from '../auth/passwords';
import { randomToken, safeEqual, sha256Hex } from '../auth/secrets';
import { leaveOrganizationGroups } from '../auth/UserService';
import type { UserSessionService } from '../auth/UserSessionService';
import {
  ENTRA_AUTHORITY,
  SsoError,
  authorizeUrl,
  exchangeCode,
  makePkce,
  remoteJwks,
  verifyIdToken,
} from './oidc';
import { mapRole, type SsoRole } from './roles';
import {
  SSO_CALLBACK_PATH,
  isSecurePublicUrl,
  ssoRedirectUri,
  type SsoConfigRow,
  type SsoConfigService,
} from './SsoConfigService';

const log = createLogger('SsoLoginService');

export type DeniedReason =
  | 'unavailable'
  | 'cancelled'
  | 'bad_state'
  | 'bad_token'
  | 'wrong_tenant'
  | 'no_role'
  | 'no_email'
  | 'email_taken'
  | 'user_disabled'
  | 'ip_not_allowed';

/** Thrown by `start`: an unknown slug and an organisation without SSO are the same answer. */
export class SsoDenied extends Error {
  /** `probe` false: the Hub's own configuration said no (not an address asking for what is not there). */
  constructor(
    readonly reason: DeniedReason,
    readonly probe = true,
  ) {
    super(reason);
    this.name = 'SsoDenied';
  }
}

export const SSO_BIND_COOKIE = 'xenon_sso_bind';
export const SSO_STATE_TTL_S = 600;

export interface SsoStart {
  redirectUrl: string;
  bindingCookie: { name: typeof SSO_BIND_COOKIE; value: string; maxAgeS: typeof SSO_STATE_TTL_S };
}

export type TestEmail = 'ok' | 'missing' | 'taken';

export type SsoFinish =
  | { kind: 'session'; token: string; csrfToken: string; expiresAt: Date; orgId: string }
  | {
      kind: 'test';
      role: SsoRole | null;
      claimNames: string[];
      /** What a first sign-in would find: an address to name the account, free or already theirs. */
      email: TestEmail;
    }
  | { kind: 'denied'; reason: DeniedReason };

export interface SsoLoginServiceDeps {
  db: any;
  config: SsoConfigService;
  sessions: UserSessionService;
  publicUrl: string | null;
  audit?: AuditSink;
  fetchFn?: typeof fetch;
  /** Tests point this at a fake; the real authority otherwise. */
  authorityBase?: string;
  now?: () => Date;
  /**
   * Told when a sign-in changed what the person may do in `orgId` (Entra removed their role,
   * ending their membership and sessions there, or changed it), once that committed: the Hub
   * closes their live event streams there at once (`Revocation.forActorInOrg`), and they reopen
   * with what the person may do now.
   */
  onMembershipChanged?: (orgId: string, userId: string, how: 'removed' | 'role') => void;
  /** IP allowlists (ADR-0053): no SSO session is made for an address the organisation refuses. */
  ipPolicy?: IpPolicy;
  /** `XENON_SSO_ALLOW_PRIVATE`: a generic provider may be at a loopback or private address. */
  allowPrivate?: boolean;
}

/**
 * What the transaction of a sign-in decided, and the membership events it caused. The events are
 * recorded only once it committed: a transaction retried after a unique violation, or rolled back,
 * must leave none behind.
 */
type Decision =
  | { denied: DeniedReason; userId?: string; events?: AuditEventInput[]; changed?: boolean }
  | {
      userId: string;
      role: string;
      created: boolean;
      events: AuditEventInput[];
      /** An existing membership's role changed. */
      changed?: boolean;
    };

/** A membership change Entra caused at the person's own sign-in, as UserService audits its own. */
function memberEvent(
  action: 'member.join' | 'member.role_change' | 'member.remove',
  orgId: string,
  userId: string,
  detail: Record<string, string>,
): AuditEventInput {
  return {
    orgId,
    action,
    outcome: 'success',
    actor: { type: 'user', id: userId },
    target: { type: 'user', id: userId },
    detail: { ...detail, source: 'sso' },
  };
}

const TOKEN_MAX = 256;
// Entra's authorization codes are long, but not this long.
const CODE_MAX = 8192;
const EMAIL_MAX = 320;
const NAME_MAX = 200;
const HINT_MAX = 256;

const isParam = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

const isUniqueViolation = (err: unknown): boolean => (err as any)?.code === 'P2002';

/** Same lock order as `UserService`: the user row before anything about their memberships. */
async function lockUser(tx: any, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
}

/**
 * The address for a new user: the `email` claim, else a `preferred_username` that is an address.
 * Neither is verified by Entra, which is why it only names a new user and never finds one.
 */
function emailOf(payload: Record<string, unknown>): string | null {
  for (const claim of [payload.email, payload.preferred_username]) {
    if (typeof claim !== 'string') continue;
    const email = normalizeEmail(claim);
    if (email.length <= EMAIL_MAX && /^[^\s@]+@[^\s@]+$/.test(email)) return email;
  }
  return null;
}

export class SsoLoginService {
  private readonly db: any;
  private readonly now: () => Date;
  private readonly authorityBase: string;
  private readonly jwks = new Map<string, JWTVerifyGetKey>();
  /** Generic providers' signing keys, fetched through the guard (ADR-0054). */
  private readonly idpKeys = new IdpKeySets();

  constructor(private readonly deps: SsoLoginServiceDeps) {
    this.db = deps.db;
    this.now = deps.now ?? (() => new Date());
    this.authorityBase = deps.authorityBase ?? ENTRA_AUTHORITY;
  }

  async start(a: { orgSlug: string; loginHint?: string }): Promise<SsoStart> {
    if (!isSecurePublicUrl(this.deps.publicUrl)) throw new SsoDenied('unavailable', false);
    if (!isParam(a.orgSlug, 200)) throw new SsoDenied('unavailable');
    const found = await this.deps.config.findByOrgSlug(a.orgSlug);
    if (!found || !found.config.enabled) throw new SsoDenied('unavailable');
    return this.begin(found.orgId, found.config, 'login', null, a.loginHint);
  }

  /**
   * A test of the organisation's settings by an org admin: allowed before SSO is enabled, bound to
   * the admin's own browser session, and it never signs anyone in.
   */
  async startTest(a: { orgId: string; sessionId: string }): Promise<SsoStart> {
    if (!isSecurePublicUrl(this.deps.publicUrl)) throw new SsoDenied('unavailable');
    if (!(await this.adminSessionIn(a.sessionId, a.orgId))) throw new SsoDenied('bad_state');
    const config = await this.db.ssoConfig.findUnique({ where: { organizationId: a.orgId } });
    if (!config) throw new SsoDenied('unavailable');
    return this.begin(a.orgId, config, 'test', a.sessionId);
  }

  async finish(a: {
    state?: string;
    code?: string;
    error?: string;
    bindingCookie?: string;
    ip?: string;
    userAgent?: string;
  }): Promise<SsoFinish> {
    const row = await this.liveState(a.state, a.bindingCookie);
    // Entra's own error (the user cancelled, or AADSTS text): its wording is never kept.
    if (a.error !== undefined && a.error !== null && a.error !== '') {
      if (row) await this.deny(row, 'cancelled', a.ip);
      return { kind: 'denied', reason: 'cancelled' };
    }
    if (!row) return { kind: 'denied', reason: 'bad_state' };

    const config: SsoConfigRow | null = await this.db.ssoConfig.findUnique({
      where: { organizationId: row.organizationId },
    });
    if (!config || (row.mode !== 'test' && !config.enabled)) {
      return this.deny(row, 'unavailable', a.ip);
    }
    if (!isSecurePublicUrl(this.deps.publicUrl)) return this.deny(row, 'unavailable', a.ip);
    if (
      row.mode === 'test' &&
      !(await this.adminSessionIn(row.testUserSessionId, config.organizationId))
    ) {
      return this.deny(row, 'bad_state', a.ip);
    }
    if (!isParam(a.code, CODE_MAX)) return this.deny(row, 'bad_token', a.ip);

    let claims: Awaited<ReturnType<typeof verifyIdToken>>;
    let payload: Record<string, unknown>;
    try {
      const clientSecret = await this.deps.config.secretFor(config.organizationId);
      let idToken: string;
      if (config.provider === 'oidc') {
        // Generic OpenID Connect (ADR-0054): endpoints from the saved discovery, keys through
        // the guard, the issuer exactly as saved.
        const allowPrivate = this.deps.allowPrivate === true;
        if (!config.tokenEndpoint || !config.jwksUri) throw new SsoError('exchange_failed');
        const jwksUri = config.jwksUri;
        ({ idToken } = await genericExchangeCode({
          tokenEndpoint: config.tokenEndpoint,
          clientId: config.clientId,
          clientSecret,
          redirectUri: this.redirectUri(),
          code: a.code,
          verifier: row.codeVerifier,
          allowPrivate,
        }));
        claims = await verifyGenericIdToken({
          idToken,
          issuer: config.tenantId,
          clientId: config.clientId,
          nonce: row.nonce,
          rolesClaim: config.rolesClaim ?? 'roles',
          keys: (fresh) => this.idpKeys.get(jwksUri, allowPrivate, fresh),
          now: this.now(),
        });
      } else {
        ({ idToken } = await exchangeCode({
          tenantId: config.tenantId,
          clientId: config.clientId,
          clientSecret,
          redirectUri: this.redirectUri(),
          code: a.code,
          verifier: row.codeVerifier,
          fetchFn: this.deps.fetchFn,
          authorityBase: this.authorityBase,
        }));
        claims = await verifyIdToken({
          idToken,
          tenantId: config.tenantId,
          clientId: config.clientId,
          nonce: row.nonce,
          jwks: this.jwksFor(config.tenantId),
          now: this.now(),
        });
      }
      // Read only after the signature and claims verified.
      payload = decodeJwt(idToken) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof SsoError && (err.code === 'bad_tenant' || err.code === 'bad_issuer')) {
        return this.deny(row, 'wrong_tenant', a.ip);
      }
      // The code or a stored secret problem: named by kind only, never by message.
      if (!(err instanceof SsoError)) {
        log.warn(
          `SSO callback for organisation ${row.organizationId} failed: ${(err as Error)?.name}`,
        );
      }
      return this.deny(row, 'bad_token', a.ip);
    }

    const role = mapRole(claims.roles, config.roleMap);
    if (row.mode === 'test')
      return this.finishTest(row, config.tenantId, claims.oid, role, payload);
    return this.finishLogin(row, config, claims, payload, role, a);
  }

  private async finishTest(
    row: any,
    tenantId: string,
    oid: string,
    role: SsoRole | null,
    payload: Record<string, unknown>,
  ): Promise<SsoFinish> {
    if (!(await this.spend(row, async () => undefined)).spent) {
      return { kind: 'denied', reason: 'bad_state' };
    }
    const email = await this.testEmail(tenantId, oid, payload);
    // A test that maps no role, or whose token a real first sign-in would turn away (no address,
    // or one a local account holds), has not shown that anyone could sign in.
    if (role && email === 'ok') await this.deps.config.markTested(row.organizationId);
    // Names only: the values (oid, email, roles) are the person's, not the admin's.
    return { kind: 'test', role, claimNames: Object.keys(payload).sort(), email };
  }

  /** What `decide` would find for this person's address, without creating anything. */
  private async testEmail(
    tenantId: string,
    oid: string,
    payload: Record<string, unknown>,
  ): Promise<TestEmail> {
    // Someone already signing in with this identity is found by it, whatever their address.
    const identity = await this.db.userIdentity.findUnique({
      where: { tenantId_oid: { tenantId, oid } },
      select: { userId: true },
    });
    if (identity) return 'ok';
    const email = emailOf(payload);
    if (!email) return 'missing';
    const holder = await this.db.user.findUnique({ where: { email }, select: { id: true } });
    return holder ? 'taken' : 'ok';
  }

  /** The change is committed: a failure to close connections is logged, never thrown. */
  private membershipChanged(orgId: string, userId: string, how: 'removed' | 'role'): void {
    try {
      this.deps.onMembershipChanged?.(orgId, userId, how);
    } catch (err) {
      log.error(`Could not close the connections of user ${userId}: ${(err as Error)?.message}`);
    }
  }

  private async finishLogin(
    row: any,
    config: SsoConfigRow,
    claims: { oid: string; name?: string; roles: string[] },
    payload: Record<string, unknown>,
    role: SsoRole | null,
    a: { ip?: string; userAgent?: string },
  ): Promise<SsoFinish> {
    const orgId = config.organizationId;
    const email = emailOf(payload);
    const attempt = () =>
      this.spend(row, (tx) => this.decide(tx, orgId, config.tenantId, claims, email, role));
    let outcome: { spent: boolean; value?: Decision };
    try {
      outcome = await attempt();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent first sign-in committed a user or identity this one also tried to create:
      // the same person in two tabs, or another person with the address. The transaction rolled
      // back and the state is unspent, so decide once more against what committed: the same oid
      // now finds its identity, and an address held by someone else is email_taken as usual.
      try {
        outcome = await attempt();
      } catch (again) {
        if (!isUniqueViolation(again)) throw again;
        return this.deny(row, 'bad_state', a.ip);
      }
    }
    if (!outcome.spent) return { kind: 'denied', reason: 'bad_state' };
    const decision = outcome.value!;
    // Committed: close what the change outdates before anything else can fail.
    if (decision.changed && decision.userId) {
      // Denied with a change: Entra removed the role, and the membership with it.
      const how = 'denied' in decision ? 'removed' : 'role';
      this.membershipChanged(orgId, decision.userId, how);
    }
    for (const event of decision.events ?? []) {
      await this.deps.audit?.record({ ...event, ...(a.ip ? { ip: a.ip } : {}) });
    }
    if ('denied' in decision) return this.denied(orgId, decision.denied, a.ip, decision.userId);

    // A session from a refused address could make no request at all (ADR-0053).
    if (this.deps.ipPolicy && !(await this.deps.ipPolicy.allows(orgId, normalizeAddress(a.ip)))) {
      return this.denied(orgId, 'ip_not_allowed', a.ip, decision.userId);
    }
    // After the commit: if this fails the state is already spent, so the browser starts again.
    const session = await this.deps.sessions.create(decision.userId, orgId, {
      method: 'sso',
      maxAgeMs: config.sessionMaxMinutes * 60_000,
      ip: a.ip,
      userAgent: a.userAgent,
    });
    await this.deps.audit?.record({
      orgId,
      action: 'auth.sso.login',
      outcome: 'success',
      actor: { type: 'user', id: decision.userId },
      target: { type: 'user', id: decision.userId },
      ...(a.ip ? { ip: a.ip } : {}),
      detail: { role: decision.role, created: decision.created },
    });
    return { kind: 'session', orgId, ...session };
  }

  /** Finds or creates the person and syncs their membership, inside the state's transaction. */
  private async decide(
    tx: any,
    orgId: string,
    tenantId: string,
    claims: { oid: string; name?: string },
    email: string | null,
    role: SsoRole | null,
  ): Promise<Decision> {
    const now = this.now();
    const identity = await tx.userIdentity.findUnique({
      where: { tenantId_oid: { tenantId, oid: claims.oid } },
    });
    if (identity) {
      const userId: string = identity.userId;
      await lockUser(tx, userId);
      // A disabled user is refused whatever Entra says, and nothing of theirs is changed.
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || user.status !== 'active') return { denied: 'user_disabled', userId };
      const key = { userId_organizationId: { userId, organizationId: orgId } };
      const membership = await tx.membership.findUnique({ where: key });
      if (!role) {
        // Break-glass is the way in when Entra is wrong or down: SSO never ends it or its sessions.
        if (membership?.breakGlass) return { denied: 'no_role', userId };
        // Removed in Entra: end what they have here, and the membership SSO gave them. Local
        // memberships, and other organisations, are not SSO's to change.
        const { count } = await tx.membership.deleteMany({
          where: { userId, organizationId: orgId, source: 'sso', breakGlass: false },
        });
        // Nothing of SSO's to end (a local membership, or none): their sessions are not ours.
        if (count === 0) return { denied: 'no_role', userId };
        await tx.userSession.updateMany({
          where: { userId, organizationId: orgId, revokedAt: null },
          data: { revokedAt: now },
        });
        // As the members page removes a member: off the pools and teams too.
        await leaveOrganizationGroups(tx, orgId, userId);
        return {
          denied: 'no_role',
          userId,
          changed: true,
          events: [memberEvent('member.remove', orgId, userId, { role: membership!.role })],
        };
      }
      let effective: string = role;
      let changed = false;
      const events: AuditEventInput[] = [];
      if (!membership) {
        await tx.membership.create({
          data: { userId, organizationId: orgId, role, source: 'sso' },
        });
        events.push(memberEvent('member.join', orgId, userId, { role }));
      } else if (membership.source === 'sso' && !membership.breakGlass) {
        if (membership.role !== role) {
          await tx.membership.update({ where: key, data: { role } });
          changed = true;
          events.push(
            memberEvent('member.role_change', orgId, userId, { role, from: membership.role }),
          );
        }
      } else {
        // The organisation manages this membership itself (a local or break-glass one); Entra
        // only lets the person in.
        effective = membership.role;
      }
      await tx.user.update({ where: { id: userId }, data: { lastLoginAt: now } });
      return { userId, role: effective, created: false, events, changed };
    }

    if (!role) return { denied: 'no_role' };
    if (!email) return { denied: 'no_email' };
    // Never matched to an existing account: an admin changes the local account's email instead.
    if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
      return { denied: 'email_taken' };
    }
    const name = claims.name?.trim().slice(0, NAME_MAX) || email.split('@')[0];
    const user = await tx.user.create({
      data: { email, name, status: 'active', platformAdmin: false, lastLoginAt: now },
    });
    await tx.userIdentity.create({
      data: { userId: user.id, organizationId: orgId, tenantId, oid: claims.oid },
    });
    await tx.membership.create({
      data: { userId: user.id, organizationId: orgId, role, source: 'sso' },
    });
    return {
      userId: user.id,
      role,
      created: true,
      events: [memberEvent('member.join', orgId, user.id, { role })],
    };
  }

  private async begin(
    orgId: string,
    config: SsoConfigRow,
    mode: 'login' | 'test',
    testUserSessionId: string | null,
    loginHint?: string,
  ): Promise<SsoStart> {
    // Saved settings always carry the endpoints; anything else is refused before a state is kept.
    if (config.provider === 'oidc' && !config.authorizationEndpoint) {
      throw new SsoDenied('unavailable', false);
    }
    const now = this.now();
    const state = randomToken();
    const binding = randomToken();
    const nonce = randomToken();
    const { verifier, challenge } = makePkce();
    // Rows nobody came back for; the index on expires_at keeps this cheap.
    await this.db.ssoLoginState.deleteMany({ where: { expiresAt: { lt: now } } });
    await this.db.ssoLoginState.create({
      data: {
        id: sha256Hex(state),
        organizationId: orgId,
        nonce,
        codeVerifier: verifier,
        bindingHash: sha256Hex(binding),
        mode,
        testUserSessionId,
        expiresAt: new Date(now.getTime() + SSO_STATE_TTL_S * 1000),
      },
    });
    // Printable ASCII only: it goes into Entra's URL and its sign-in box.
    const hint =
      isParam(loginHint, HINT_MAX) && /^[\x20-\x7e]+$/.test(loginHint) ? loginHint : undefined;
    const common = {
      clientId: config.clientId,
      redirectUri: this.redirectUri(),
      state,
      nonce,
      challenge,
      loginHint: hint,
    };
    return {
      redirectUrl:
        config.provider === 'oidc'
          ? genericAuthorizeUrl({ ...common, authorizationEndpoint: config.authorizationEndpoint! })
          : authorizeUrl({
              ...common,
              tenantId: config.tenantId,
              authorityBase: this.authorityBase,
            }),
      bindingCookie: { name: SSO_BIND_COOKIE, value: binding, maxAgeS: SSO_STATE_TTL_S },
    };
  }

  /** The state row while it is unspent, unexpired and bound to this browser; never spends it. */
  private async liveState(state: unknown, binding: unknown): Promise<any | null> {
    if (!isParam(state, TOKEN_MAX) || !isParam(binding, TOKEN_MAX)) return null;
    const row = await this.db.ssoLoginState.findUnique({ where: { id: sha256Hex(state) } });
    if (!row || row.usedAt || row.expiresAt.getTime() <= this.now().getTime()) return null;
    // Refused without spending it: someone holding only the state must not void the real sign-in.
    if (!safeEqual(row.bindingHash, sha256Hex(binding))) return null;
    return row;
  }

  /**
   * Spends the state and runs `fn` in one transaction. The conditional update is the single-use
   * guard: of two callbacks racing on one state, the second waits on the row and then matches
   * nothing.
   */
  private async spend<T>(
    row: any,
    fn: (tx: any) => Promise<T>,
  ): Promise<{ spent: boolean; value?: T }> {
    const now = this.now();
    return this.db.$transaction(async (tx: any) => {
      const { count } = await tx.ssoLoginState.updateMany({
        where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (count !== 1) return { spent: false };
      return { spent: true, value: await fn(tx) };
    });
  }

  /** Spends the state with nothing else to write, then records the denial. */
  private async deny(row: any, reason: DeniedReason, ip?: string): Promise<SsoFinish> {
    if (!(await this.spend(row, async () => undefined)).spent) {
      return { kind: 'denied', reason: 'bad_state' };
    }
    return this.denied(row.organizationId, reason, ip);
  }

  private async denied(
    orgId: string,
    reason: DeniedReason,
    ip?: string,
    userId?: string,
  ): Promise<SsoFinish> {
    await this.audit(orgId, reason, ip, userId);
    return { kind: 'denied', reason };
  }

  private async audit(orgId: string, reason: DeniedReason, ip?: string, userId?: string) {
    await this.deps.audit?.record({
      orgId,
      action: 'auth.sso.denied',
      outcome: 'failure',
      reason,
      actor: userId ? { type: 'user', id: userId } : ANONYMOUS_ACTOR,
      ...(userId ? { target: { type: 'user', id: userId } } : {}),
      ...(ip ? { ip } : {}),
      // The code only: never a token, a claim value or Entra's error text.
      detail: { reason },
    });
  }

  /** The admin's own browser session, still live, in that organisation. */
  private async adminSessionIn(sessionId: unknown, orgId: string): Promise<boolean> {
    if (!isParam(sessionId, TOKEN_MAX)) return false;
    const p = await this.deps.sessions.verifyById(sessionId);
    return !!p && p.orgId === orgId && p.role === 'org_admin';
  }

  /** Only reached with a secure public URL (`start` and `finish` check it first). */
  private redirectUri(): string {
    return ssoRedirectUri(this.deps.publicUrl) ?? SSO_CALLBACK_PATH;
  }

  /** One key set per tenant: jose caches the keys and refetches on an unknown `kid`. */
  private jwksFor(tenantId: string): JWTVerifyGetKey {
    let set = this.jwks.get(tenantId);
    if (!set) {
      set = remoteJwks(tenantId, this.authorityBase);
      this.jwks.set(tenantId, set);
    }
    return set;
  }
}
