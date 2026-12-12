import { randomUUID } from 'crypto';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  TooManyRequestsError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import { OAUTH_SCOPES, can, type Permission, type Principal, type Role } from '../auth/principal';
import { OAUTH_ACCESS_TOKEN_PREFIX, OAUTH_REFRESH_TOKEN_PREFIX } from '../auth/credentials';
import { randomToken, sha256Hex } from '../auth/secrets';
import {
  MAX_REDIRECT_URIS,
  canonicalResource,
  cleanClientName,
  grantableScopes,
  pkceMatches,
  redirectUriProblem,
  addressPrefix,
} from './rules';

const log = createLogger('OAuth');

const DAY_MS = 24 * 60 * 60_000;
/** An access token lasts an hour, never past its grant. */
export const ACCESS_TOKEN_TTL_MS = 60 * 60_000;
/** A consent request waits 10 minutes for its answer. */
export const AUTHORIZATION_TTL_MS = 10 * 60_000;
/** An authorization code is good once, for 60 seconds. */
export const CODE_TTL_MS = 60_000;
/** A registered client unused this long is forgotten. */
export const CLIENT_UNUSED_DROP_MS = 30 * DAY_MS;
/**
 * At most this many registered clients (constitution 13). To make room, the longest unused go
 * first, but never one with a sign-in waiting or a grant still live, nor one registered in the
 * last 10 minutes.
 */
export const MAX_CLIENTS = 2000;
/** A client registered this recently is never evicted: its sign-in is under way. */
const NEW_CLIENT_KEPT_MS = AUTHORIZATION_TTL_MS;
/** Registrations from one network (IPv4 address, IPv6 /64) in an hour, at most. */
export const REGISTRATIONS_PER_NETWORK_PER_HOUR = 20;
/** Unanswered consent requests at once, at most: per client, per network, and Hub-wide. */
export const PENDING_PER_CLIENT = 20;
export const PENDING_PER_NETWORK = 30;
export const MAX_PENDING_AUTHORIZATIONS = 20_000;
/** Serialises count, evict and create of clients across Hub processes (pg_advisory_xact_lock). */
const CLIENTS_LOCK = 4_518_500_185;
/** A revoked grant's rows are kept a day (the dashboard's 404 and the audit point at them). */
const REVOKED_KEPT_MS = DAY_MS;
/** An SSO member's sign-in, like their keys, lasts at most the organisation's `apiKeyMaxDays`. */
const DEFAULT_SSO_MAX_DAYS = 90;

/** A public client as the token and authorize routes read it. */
export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_id_issued_at: number;
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
}

export interface OAuthTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
  refresh_token: string;
}

/** What the consent page shows. */
export interface ConsentView {
  id: string;
  client: { id: string; name: string };
  redirectUri: string;
  redirectHost: string;
  /** What the person would grant: the scopes asked for, cut to their role. */
  scopes: Permission[];
  expiresAt: string;
}

/** A grant as the dashboard lists it; never a token or its hash. */
export interface GrantSummary {
  id: string;
  clientId: string;
  clientName: string;
  userId: string;
  scopes: Permission[];
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
}

/** Why consent is refused before any answer: the request is not this person's to answer. */
export class ConsentError extends Error {
  constructor(
    readonly code: 'dashboard_sign_in_required' | 'not_a_member',
    message: string,
  ) {
    super(message);
    this.name = 'ConsentError';
  }
}

/** Ends what an agent holds on the lab (`SdkLeaseService`): set once the v1 wiring exists. */
export interface AgentLeaseEnder {
  endLeasesOfGrant(grantId: string, reason: string): Promise<number>;
  /** Ends the user's agent leases in every organisation but `keepOrgIds`. */
  endAgentLeasesOf(userId: string, keepOrgIds: string[], reason: string): Promise<number>;
}

export interface OAuthServiceOptions {
  audit?: AuditSink;
  /** Days a refresh token may go unused (XENON_MCP_REFRESH_IDLE_DAYS, 30). */
  refreshIdleDays?: number;
  /** Days a sign-in lasts at most (XENON_MCP_REFRESH_MAX_DAYS, 90). */
  refreshMaxDays?: number;
  now?: () => Date;
  /** Tests only: the client cap (MAX_CLIENTS by default). */
  maxClients?: number;
}

interface GrantRow {
  id: string;
  organizationId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  refreshHash: string;
  rotatedFrom: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

interface AuthorizationRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  redirect_uri_given: boolean;
  code_challenge: string;
  resource: string;
  organization_id: string | null;
  user_id: string | null;
  granted_scopes: string[];
  code_expires_at: Date | null;
  used_at: Date | null;
  grant_id: string | null;
}

const asPermissions = (scopes: readonly string[]): Permission[] =>
  OAUTH_SCOPES.filter((s) => scopes.includes(s));

/**
 * Agent sign-in on `/xenon/mcp` (docs/adr/0045): the Hub as an OAuth 2.1 authorization server for
 * public clients with PKCE, its state in Postgres so any Hub process answers any step.
 *
 * - Clients register themselves (RFC 7591) and are global, like users.
 * - A consent request (`oauth_authorizations`) is answered once on the dashboard by the person
 *   whose browser opens it, in that browser session's organisation; its code is good once, for a
 *   minute, and only with the PKCE verifier. A code presented twice revokes the grant the first
 *   exchange made.
 * - A grant is that person's membership lent to the client for the consented scopes. Its access
 *   tokens (`xoa_…`, an hour) are checked against the database on every request, and the person's
 *   role is read again each time: permissions are role ∩ scopes. Its refresh token (`xor_…`)
 *   rotates on every use; a rotated one presented again revokes the whole grant.
 * - `revokeGrant` is the one way a grant ends early: its tokens stop at once and its agent leases
 *   end (`grant_revoked`).
 */
export class OAuthService {
  private readonly audit?: AuditSink;
  private readonly idleMs: number;
  private readonly maxMs: number;
  private readonly clientDropMs: number;
  private readonly maxClients: number;
  private readonly now: () => Date;
  private leases: AgentLeaseEnder | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: any,
    options: OAuthServiceOptions = {},
  ) {
    this.audit = options.audit;
    this.idleMs = (options.refreshIdleDays ?? 30) * DAY_MS;
    this.maxMs = (options.refreshMaxDays ?? 90) * DAY_MS;
    this.maxClients = options.maxClients ?? MAX_CLIENTS;
    // Never forget a client whose grant could still refresh.
    this.clientDropMs = Math.max(CLIENT_UNUSED_DROP_MS, this.idleMs);
    this.now = options.now ?? (() => new Date());
  }

  /** Where revoked grants' leases are ended; the v1 wiring sets it once the lease service exists. */
  setLeaseEnder(leases: AgentLeaseEnder | null): void {
    this.leases = leases;
  }

  // ── Clients ───

  /**
   * Registers a public client (RFC 7591). Only the name and redirect URIs are kept; any secret,
   * logo or other metadata is ignored. Refused (`too_many_requests`) as the 21st from one network
   * in an hour, or when the Hub holds MAX_CLIENTS and none can make room. Counting, evicting and
   * creating run under one advisory lock, so two Hub processes cannot both take the last place.
   *
   * Not audited: the request is anonymous and belongs to no organisation, so a record would only
   * let anyone write into some organisation's trail. The client's name is audited at consent, in
   * the consenting organisation (ADR-0045).
   */
  async registerClient(
    metadata: { redirect_uris?: unknown; client_name?: unknown },
    address?: string | null,
  ) {
    const uris = metadata.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0) {
      throw new InvalidClientMetadataError('a client needs at least one redirect URI');
    }
    if (uris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(
        `a client may have at most ${MAX_REDIRECT_URIS} redirect URIs`,
      );
    }
    for (const uri of uris) {
      const problem = redirectUriProblem(uri);
      if (problem) {
        throw new InvalidClientMetadataError(
          `the redirect URI ${String(uri).slice(0, 200)} ${problem}`,
        );
      }
    }
    const redirectUris = [...new Set(uris as string[])];
    const name = cleanClientName(metadata.client_name);
    const network = sha256Hex(addressPrefix(address));
    const now = this.now();
    const id = randomUUID();
    await this.db.$transaction(async (tx: any) => {
      await tx.$queryRawUnsafe(
        `SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${CLIENTS_LOCK})) AS l`,
      );
      const recent = await tx.oAuthClient.count({
        where: { registeredFrom: network, createdAt: { gt: new Date(now.getTime() - 3_600_000) } },
      });
      if (recent >= REGISTRATIONS_PER_NETWORK_PER_HOUR) {
        throw new TooManyRequestsError(
          `At most ${REGISTRATIONS_PER_NETWORK_PER_HOUR} agents may register from one network in an hour`,
        );
      }
      await tx.oAuthClient.deleteMany({
        where: { lastUsedAt: { lt: new Date(now.getTime() - this.clientDropMs) } },
      });
      await this.makeRoomForClient(tx, now);
      await tx.oAuthClient.create({
        data: { id, name, redirectUris, createdAt: now, lastUsedAt: now, registeredFrom: network },
      });
    });
    log.info(`registered agent client ${id}`);
    return this.clientOf({ id, name, redirectUris, createdAt: now });
  }

  /** The client, or null when unknown or forgotten. */
  async getClient(clientId: unknown): Promise<OAuthClient | null> {
    if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 100) return null;
    const row = await this.db.oAuthClient.findUnique({ where: { id: clientId } });
    if (!row) return null;
    if (this.now().getTime() - row.lastUsedAt.getTime() > this.clientDropMs) return null;
    return this.clientOf(row);
  }

  private clientOf(row: { id: string; name: string; redirectUris: string[]; createdAt: Date }) {
    return {
      client_id: row.id,
      client_name: row.name,
      redirect_uris: row.redirectUris,
      client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  private async noteClientUsed(clientId: string): Promise<void> {
    await this.db.oAuthClient
      .updateMany({ where: { id: clientId }, data: { lastUsedAt: this.now() } })
      .catch((err: Error) => log.debug(`could not note a client's use: ${err.message}`));
  }

  /**
   * Deletes consent requests past their time, but never one whose code is still good: the code's
   * minute may outlast the request's ten (answered in its last seconds).
   */
  private async pruneAuthorizations(now: Date): Promise<void> {
    await this.db.oAuthAuthorization.deleteMany({
      where: {
        expiresAt: { lt: now },
        OR: [{ codeExpiresAt: null }, { codeExpiresAt: { lt: now } }],
      },
    });
  }

  private async dropUnusedClients(now: Date): Promise<void> {
    await this.db.oAuthClient.deleteMany({
      where: { lastUsedAt: { lt: new Date(now.getTime() - this.clientDropMs) } },
    });
  }

  /**
   * At the cap, evicts the longest-unused clients that nobody is using: no consent request of
   * theirs waiting or with a code still good, no grant of theirs live (refreshed within the idle
   * window, not revoked, not past its end), and registered more than 10 minutes ago. Refuses
   * when there are not enough. Runs in the registration's locked transaction.
   */
  private async makeRoomForClient(tx: any, now: Date): Promise<void> {
    const over = (await tx.oAuthClient.count()) - this.maxClients + 1;
    if (over <= 0) return;
    const inUse: { client_id: string }[] = await tx.$queryRawUnsafe(
      `SELECT DISTINCT client_id FROM oauth_grants
        WHERE rotated_from IS NULL AND revoked_at IS NULL AND expires_at > $1 AND last_used_at > $2
       UNION
       SELECT DISTINCT client_id FROM oauth_authorizations
        WHERE used_at IS NULL AND (expires_at > $1 OR code_expires_at > $1)`,
      now,
      new Date(now.getTime() - this.idleMs),
    );
    const evict = await tx.oAuthClient.findMany({
      where: {
        id: { notIn: inUse.map((r) => r.client_id) },
        createdAt: { lt: new Date(now.getTime() - NEW_CLIENT_KEPT_MS) },
      },
      orderBy: { lastUsedAt: 'asc' },
      select: { id: true },
      take: over,
    });
    if (evict.length < over) {
      throw new TooManyRequestsError(
        `This Hub already has ${this.maxClients} registered agents in use. Try again later.`,
      );
    }
    await tx.oAuthClient.deleteMany({
      where: { id: { in: evict.map((c: { id: string }) => c.id) } },
    });
  }

  // ── Consent ───

  /**
   * Writes a consent request for an authorize call the route has checked (client, redirect URI,
   * PKCE challenge, scopes, resource) and answers its id; the browser goes to the dashboard's
   * consent page with it. No organisation yet: the request carries no credential.
   */
  async beginAuthorization(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: Permission[];
    state?: string;
    resource: string;
    /** Whether the request named `redirect_uri` (the token request must then repeat it). */
    redirectUriGiven: boolean;
    /** The requesting client address; only its network's hash is kept. */
    address?: string | null;
  }): Promise<string> {
    const now = this.now();
    await this.pruneAuthorizations(now);
    const network = sha256Hex(addressPrefix(input.address));
    // Only unanswered requests count: one per sign-in a person has not answered yet.
    const waiting = { decidedAt: null, expiresAt: { gt: now } };
    const [ofClient, ofNetwork, all] = await Promise.all([
      this.db.oAuthAuthorization.count({ where: { ...waiting, clientId: input.clientId } }),
      this.db.oAuthAuthorization.count({ where: { ...waiting, addressKey: network } }),
      this.db.oAuthAuthorization.count({ where: waiting }),
    ]);
    if (
      ofClient >= PENDING_PER_CLIENT ||
      ofNetwork >= PENDING_PER_NETWORK ||
      all >= MAX_PENDING_AUTHORIZATIONS
    ) {
      throw new TooManyRequestsError(
        'Too many sign-ins are waiting for an answer. Answer or let them expire, then try again.',
      );
    }
    const id = randomUUID();
    await this.db.oAuthAuthorization.create({
      data: {
        id,
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        redirectUriGiven: input.redirectUriGiven,
        addressKey: network,
        codeChallenge: input.codeChallenge,
        scopes: input.scopes,
        state: input.state ?? null,
        resource: input.resource,
        createdAt: now,
        expiresAt: new Date(now.getTime() + AUTHORIZATION_TTL_MS),
      },
    });
    return id;
  }

  /**
   * The consent request `id` for the signed-in person `p`, binding it to them and their
   * organisation the first time it is opened. Null (the route's 404) when it is unknown, expired,
   * answered, or already opened by someone else.
   */
  async openConsent(id: string, p: Principal): Promise<ConsentView | null> {
    const role = await this.consentingRole(p);
    const now = this.now();
    const bound = await this.db.oAuthAuthorization.updateMany({
      where: {
        id,
        decidedAt: null,
        expiresAt: { gt: now },
        OR: [{ userId: null }, { userId: p.actor.id }],
      },
      data: { userId: p.actor.id, organizationId: p.orgId },
    });
    if (bound.count !== 1) return null;
    const row = await this.db.oAuthAuthorization.findUnique({ where: { id } });
    const client = await this.getClient(row.clientId);
    if (!client) return null;
    return {
      id: row.id,
      client: { id: client.client_id, name: client.client_name },
      redirectUri: row.redirectUri,
      redirectHost: new URL(row.redirectUri).host,
      scopes: grantableScopes(role, row.scopes),
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  /**
   * The person's answer to consent request `id`, once. Answers where the browser goes back to the
   * agent (its redirect URI with a code or `error=access_denied`, and its `state`); null (404) when
   * the request is not theirs in this organisation, expired or answered. Nothing is granted yet:
   * the code is exchanged for the grant at the token endpoint.
   */
  async answerConsent(
    id: string,
    p: Principal,
    allow: boolean,
  ): Promise<{ redirectTo: string } | null> {
    const role = await this.consentingRole(p);
    const now = this.now();
    const row = await this.db.oAuthAuthorization.findFirst({
      where: {
        id,
        userId: p.actor.id,
        organizationId: p.orgId,
        decidedAt: null,
        expiresAt: { gt: now },
      },
    });
    if (!row) return null;
    const client = await this.getClient(row.clientId);
    if (!client) return null;
    const scopes = grantableScopes(role, row.scopes);
    const back = (params: Record<string, string>) => {
      const url = new URL(row.redirectUri);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      if (row.state !== null && row.state !== undefined) url.searchParams.set('state', row.state);
      return url.href;
    };
    const decide = async (data: Record<string, unknown>) =>
      (
        await this.db.oAuthAuthorization.updateMany({
          where: { id, userId: p.actor.id, organizationId: p.orgId, decidedAt: null },
          data: { decidedAt: now, ...data },
        })
      ).count === 1;
    const record = (decision: 'allow' | 'deny', granted: Permission[]) =>
      this.audit?.record({
        orgId: p.orgId,
        action: 'oauth.consent',
        target: { type: 'oauth_client', id: client.client_id },
        detail: { decision, client: client.client_name, scopes: granted.join(' ') },
      });

    if (!allow || scopes.length === 0) {
      if (!(await decide({ decision: 'deny' }))) return null;
      await record('deny', []);
      return {
        redirectTo: allow
          ? back({
              error: 'invalid_scope',
              error_description: 'None of the scopes asked for can be granted to this user',
            })
          : back({ error: 'access_denied', error_description: 'The user denied the sign-in' }),
      };
    }
    // The code goes into the redirect URL the browser follows (constitution 17's exception,
    // ADR-0045): single use, a minute, worthless without the agent's PKCE verifier.
    const code = randomToken(32);
    const decided = await decide({
      decision: 'allow',
      grantedScopes: scopes,
      codeHash: sha256Hex(code),
      codeExpiresAt: new Date(now.getTime() + CODE_TTL_MS),
      // The row lives as long as its code: housekeeping must not delete a code still good.
      expiresAt: new Date(Math.max(row.expiresAt.getTime(), now.getTime() + CODE_TTL_MS)),
    });
    if (!decided) return null;
    await record('allow', scopes);
    return { redirectTo: back({ code }) };
  }

  /** The role a consenting person grants from: a dashboard sign-in and a real membership. */
  private async consentingRole(p: Principal): Promise<Role> {
    if (p.via !== 'cookie' || p.actor.type !== 'user' || !p.sessionId) {
      throw new ConsentError(
        'dashboard_sign_in_required',
        'Allow or deny an agent from the dashboard, signed in',
      );
    }
    const membership = await this.db.membership.findUnique({
      where: { userId_organizationId: { userId: p.actor.id, organizationId: p.orgId } },
      select: { role: true },
    });
    if (!membership) {
      throw new ConsentError(
        'not_a_member',
        'Only a member of this organisation can let an agent act in it',
      );
    }
    return membership.role as Role;
  }

  // ── Tokens ───

  /**
   * Exchanges an authorization code (once). The code's row is locked, marked used and checked in
   * one transaction, so a second exchange, even a concurrent one, finds it used and revokes the
   * grant the first one made. A failed check uses the code up too.
   */
  async exchangeCode(
    client: OAuthClient,
    code: string,
    verifier: unknown,
    redirectUri: string | undefined,
    resource: string | undefined,
  ): Promise<OAuthTokens> {
    const now = this.now();
    const outcome = await this.db.$transaction(async (tx: any) => {
      const [row]: AuthorizationRow[] = await tx.$queryRawUnsafe(
        `SELECT id, client_id, redirect_uri, redirect_uri_given, code_challenge, resource,
                organization_id, user_id,
                granted_scopes, code_expires_at, used_at, grant_id
           FROM oauth_authorizations WHERE code_hash = $1 FOR UPDATE`,
        sha256Hex(code),
      );
      if (!row) return { kind: 'invalid' as const, why: 'The authorization code is not valid' };
      if (row.used_at) return { kind: 'reused' as const, grantId: row.grant_id };
      await tx.oAuthAuthorization.update({ where: { id: row.id }, data: { usedAt: now } });
      const why = this.codeProblem(row, client, verifier, redirectUri, resource, now);
      if (why) return { kind: 'invalid' as const, why };
      const issued = await this.createGrant(tx, {
        orgId: row.organization_id!,
        userId: row.user_id!,
        clientId: client.client_id,
        scopes: row.granted_scopes,
        now,
      });
      if (!issued) {
        return { kind: 'invalid' as const, why: 'The signed-in user can no longer grant this' };
      }
      await tx.oAuthAuthorization.update({
        where: { id: row.id },
        data: { grantId: issued.grantId },
      });
      return { kind: 'ok' as const, tokens: issued.tokens };
    });
    if (outcome.kind === 'reused') {
      if (outcome.grantId) await this.revokeGrant(outcome.grantId, 'code_reused');
      throw new InvalidGrantError('The authorization code was already used');
    }
    if (outcome.kind === 'invalid') throw new InvalidGrantError(outcome.why);
    await this.noteClientUsed(client.client_id);
    return outcome.tokens;
  }

  private codeProblem(
    row: AuthorizationRow,
    client: OAuthClient,
    verifier: unknown,
    redirectUri: string | undefined,
    resource: string | undefined,
    now: Date,
  ): string | null {
    if (row.client_id !== client.client_id) return 'The authorization code is not valid';
    if (!row.code_expires_at || now.getTime() >= row.code_expires_at.getTime()) {
      return 'The authorization code has expired';
    }
    if (!row.organization_id || !row.user_id) return 'The authorization code is not valid';
    // RFC 6749 §4.1.3: named at authorize, it must be sent again, identical.
    if (row.redirect_uri_given && redirectUri === undefined) {
      return 'redirect_uri is required: the authorization request named it';
    }
    if (redirectUri !== undefined && redirectUri !== row.redirect_uri) {
      return 'redirect_uri is not the one the code was issued for';
    }
    if (!pkceMatches(verifier, row.code_challenge)) {
      return 'code_verifier does not match the challenge';
    }
    if (resource !== undefined && canonicalResource(resource) !== canonicalResource(row.resource)) {
      return 'resource is not the one the code was issued for';
    }
    return null;
  }

  /**
   * A new grant and its first tokens, in `tx`: null when the user is no longer active or a member,
   * or may grant none of the scopes now. An SSO member's grant ends within the organisation's
   * `apiKeyMaxDays`, as their keys do (ADR-0044).
   */
  private async createGrant(
    tx: any,
    g: { orgId: string; userId: string; clientId: string; scopes: string[]; now: Date },
  ): Promise<{ grantId: string; tokens: OAuthTokens } | null> {
    const user = await tx.user.findUnique({ where: { id: g.userId }, select: { status: true } });
    if (!user || user.status !== 'active') return null;
    const membership = await tx.membership.findUnique({
      where: { userId_organizationId: { userId: g.userId, organizationId: g.orgId } },
      select: { role: true, source: true },
    });
    if (!membership) return null;
    const scopes = grantableScopes(membership.role as Role, g.scopes);
    if (scopes.length === 0) return null;
    let lifetime = this.maxMs;
    if (membership.source === 'sso') {
      const config = await tx.ssoConfig.findUnique({
        where: { organizationId: g.orgId },
        select: { apiKeyMaxDays: true },
      });
      lifetime = Math.min(lifetime, (config?.apiKeyMaxDays ?? DEFAULT_SSO_MAX_DAYS) * DAY_MS);
    }
    const grantId = randomUUID();
    const refresh = OAUTH_REFRESH_TOKEN_PREFIX + randomToken(32);
    const expiresAt = new Date(g.now.getTime() + lifetime);
    await tx.oAuthGrant.create({
      data: {
        id: grantId,
        organizationId: g.orgId,
        userId: g.userId,
        clientId: g.clientId,
        scopes,
        refreshHash: sha256Hex(refresh),
        createdAt: g.now,
        lastUsedAt: g.now,
        expiresAt,
      },
    });
    const access = await this.issueAccessToken(tx, {
      grantId,
      orgId: g.orgId,
      scopes,
      grantExpiresAt: expiresAt,
      now: g.now,
    });
    log.info(`agent sign-in ${grantId} for user ${g.userId} (client ${g.clientId})`);
    return { grantId, tokens: { ...access, scope: scopes.join(' '), refresh_token: refresh } };
  }

  private async issueAccessToken(
    tx: any,
    t: { grantId: string; orgId: string; scopes: Permission[]; grantExpiresAt: Date; now: Date },
  ) {
    const token = OAUTH_ACCESS_TOKEN_PREFIX + randomToken(32);
    const expiresAt = new Date(
      Math.min(t.now.getTime() + ACCESS_TOKEN_TTL_MS, t.grantExpiresAt.getTime()),
    );
    await tx.oAuthAccessToken.create({
      data: {
        tokenHash: sha256Hex(token),
        grantId: t.grantId,
        organizationId: t.orgId,
        scopes: t.scopes,
        createdAt: t.now,
        expiresAt,
      },
    });
    return {
      access_token: token,
      token_type: 'Bearer' as const,
      expires_in: Math.max(1, Math.floor((expiresAt.getTime() - t.now.getTime()) / 1000)),
    };
  }

  /**
   * Exchanges a refresh token for a new pair; the old one is spent. A spent token presented again
   * (within the idle window, as long as it could have worked) revokes the whole grant. `scopes`
   * may narrow the new access token, never widen it.
   */
  async exchangeRefresh(
    client: OAuthClient,
    refreshToken: string,
    scopes: string[] | undefined,
  ): Promise<OAuthTokens> {
    const now = this.now();
    const presented = sha256Hex(refreshToken);
    const row: GrantRow | null = await this.db.oAuthGrant.findUnique({
      where: { refreshHash: presented },
    });
    if (!row) throw new InvalidGrantError('The refresh token is not valid');
    if (row.rotatedFrom) {
      if (now.getTime() - row.createdAt.getTime() >= this.idleMs) {
        throw new InvalidGrantError('The refresh token is not valid');
      }
      await this.refreshReused(row.rotatedFrom);
      throw new InvalidGrantError('The refresh token was already used; this sign-in is revoked');
    }
    if (row.clientId !== client.client_id || !this.isLive(row, now)) {
      throw new InvalidGrantError('The refresh token is not valid');
    }
    const asked = (scopes ?? []).filter(Boolean);
    const extra = asked.filter((s) => !row.scopes.includes(s));
    if (extra.length > 0) {
      throw new InvalidScopeError(`A refresh cannot add scopes: ${extra.join(', ')}`);
    }
    const principal = await this.principalOfGrant(row.id);
    if (!principal) {
      // A user who left keeps nothing: the grant ends with its leases.
      await this.revokeGrant(row.id, 'user_departed');
      throw new InvalidGrantError('The signed-in user can no longer use this sign-in');
    }
    // The new access token's scopes; the grant (and the next refresh) keeps all of its own.
    const granted = asked.length > 0 ? asPermissions(asked) : asPermissions(row.scopes);
    const next = OAUTH_REFRESH_TOKEN_PREFIX + randomToken(32);
    const issued = await this.db.$transaction(async (tx: any) => {
      const claim = await tx.oAuthGrant.updateMany({
        where: { id: row.id, refreshHash: presented, revokedAt: null },
        data: { refreshHash: sha256Hex(next), lastUsedAt: now },
      });
      if (claim.count !== 1) return null;
      await tx.oAuthGrant.create({
        data: {
          id: randomUUID(),
          organizationId: row.organizationId,
          userId: row.userId,
          clientId: row.clientId,
          scopes: row.scopes,
          refreshHash: presented,
          rotatedFrom: row.id,
          createdAt: now,
          lastUsedAt: now,
          expiresAt: row.expiresAt,
          revokedAt: now,
          revokeReason: 'rotated',
        },
      });
      return this.issueAccessToken(tx, {
        grantId: row.id,
        orgId: row.organizationId,
        scopes: granted,
        grantExpiresAt: row.expiresAt,
        now,
      });
    });
    if (!issued) {
      // Exchanged by another request in between: the same token twice.
      await this.refreshReused(row.id);
      throw new InvalidGrantError('The refresh token was already used; this sign-in is revoked');
    }
    await this.noteClientUsed(client.client_id);
    return { ...issued, scope: granted.join(' '), refresh_token: next };
  }

  /**
   * A spent refresh token came back: revoke its grant, and record the reuse only when this call
   * revoked it. A replay after the grant was already revoked (by an earlier replay, the person or
   * a race with revocation) writes nothing, so replaying cannot fill the audit trail.
   */
  private async refreshReused(grantId: string): Promise<void> {
    if (!(await this.revokeGrant(grantId, 'refresh_reuse'))) return;
    const grant = await this.db.oAuthGrant.findUnique({ where: { id: grantId } });
    if (grant) {
      await this.audit?.record({
        orgId: grant.organizationId,
        action: 'oauth.refresh_reuse',
        target: { type: 'oauth_grant', id: grantId },
        outcome: 'failure',
        reason: 'a spent refresh token was presented again',
        detail: { user: grant.userId, client: grant.clientId },
      });
    }
  }

  /**
   * RFC 7009: a refresh or access token of `client` revokes its grant. Anything else (another
   * client's token, an unknown one) does nothing, and the route answers the same.
   */
  async revokeToken(client: OAuthClient, token: string): Promise<void> {
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return;
    const hash = sha256Hex(token);
    let grantId: string | null = null;
    if (token.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)) {
      const row = await this.db.oAuthGrant.findUnique({ where: { refreshHash: hash } });
      grantId = row ? (row.rotatedFrom ?? row.id) : null;
    } else if (token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      const row = await this.db.oAuthAccessToken.findUnique({ where: { tokenHash: hash } });
      grantId = row?.grantId ?? null;
    }
    if (!grantId) return;
    const grant = await this.db.oAuthGrant.findUnique({ where: { id: grantId } });
    if (grant && grant.clientId === client.client_id) await this.revokeGrant(grantId, 'client');
  }

  // ── Checking ───

  /**
   * The principal of an access token (`xoa_…`), on `/xenon/mcp` only: the grant's user in its
   * organisation, their role read now, limited to the grant's scopes. Null when the token is
   * unknown or expired, the grant ended, or the user is no longer active or a member.
   */
  async verifyAccessToken(token: string): Promise<Principal | null> {
    if (typeof token !== 'string' || token.length > 256) return null;
    const row = await this.db.oAuthAccessToken.findUnique({
      where: { tokenHash: sha256Hex(token) },
    });
    if (!row || this.now().getTime() >= row.expiresAt.getTime()) return null;
    const principal = await this.principalOfGrant(row.grantId);
    if (!principal) return null;
    // A refresh may have narrowed this token below its grant's scopes.
    const tokenScopes: string[] = row.scopes ?? [];
    return {
      ...principal,
      scopes: (principal.scopes as Permission[]).filter((s) => tokenScopes.includes(s)),
    };
  }

  /**
   * A grant's principal while it is live and its user is active and still a member: what an
   * access token and a WebDriver token minted under the grant (`g:<id>`) resolve to. Never a
   * platform admin, never a team: the person's membership only, and the role read on every use.
   * `credentialExpiresAt` is the grant's end, so what the agent mints (a WebDriver token, a day at
   * most) is not cut to the access token's hour; revoking the grant refuses it at once.
   */
  async principalOfGrant(grantId: string): Promise<Principal | null> {
    if (typeof grantId !== 'string' || grantId.length === 0) return null;
    const grant: GrantRow | null = await this.db.oAuthGrant.findUnique({ where: { id: grantId } });
    if (!grant || grant.rotatedFrom || !this.isLive(grant, this.now())) return null;
    const user = await this.db.user.findUnique({
      where: { id: grant.userId },
      select: { status: true },
    });
    if (!user || user.status !== 'active') return null;
    const membership = await this.db.membership.findUnique({
      where: {
        userId_organizationId: { userId: grant.userId, organizationId: grant.organizationId },
      },
      select: { role: true },
    });
    if (!membership) return null;
    return {
      orgId: grant.organizationId,
      actor: { type: 'user', id: grant.userId },
      role: membership.role as Role,
      platformAdmin: false,
      scopes: asPermissions(grant.scopes),
      credentialExpiresAt: grant.expiresAt.getTime(),
      via: 'oauth',
      grantId: grant.id,
    };
  }

  private isLive(
    row: Pick<GrantRow, 'revokedAt' | 'expiresAt' | 'createdAt' | 'lastUsedAt'>,
    now: Date,
  ) {
    const t = now.getTime();
    if (row.revokedAt) return false;
    if (t >= row.expiresAt.getTime()) return false;
    if (t - row.createdAt.getTime() >= this.maxMs) return false;
    return t - row.lastUsedAt.getTime() < this.idleMs;
  }

  // ── Grants ───

  /**
   * Revokes a grant with every row of it: its access tokens stop at once (they are deleted, and
   * every check reads the grant), and its agent leases end (`grant_revoked`). Runs its lease step
   * even for a grant already revoked, so a revoke that failed half way can be repeated. True when
   * the grant was live until now.
   */
  async revokeGrant(grantId: string, reason: string): Promise<boolean> {
    const grant: GrantRow | null = await this.db.oAuthGrant.findUnique({ where: { id: grantId } });
    if (!grant) return false;
    const id = grant.rotatedFrom ?? grant.id;
    const now = this.now();
    const [changed] = await this.db.$transaction([
      this.db.oAuthGrant.updateMany({
        where: { id, revokedAt: null },
        data: { revokedAt: now, revokeReason: reason.slice(0, 100) },
      }),
      this.db.oAuthAccessToken.deleteMany({ where: { grantId: id } }),
    ]);
    const main: GrantRow | null =
      id === grant.id ? grant : await this.db.oAuthGrant.findUnique({ where: { id } });
    if (changed.count > 0 && main) {
      log.info(`revoked agent sign-in ${id} (${reason})`);
      await this.audit?.record({
        orgId: main.organizationId,
        action: 'oauth.grant_revoke',
        target: { type: 'oauth_grant', id },
        detail: { reason: reason.slice(0, 100), user: main.userId, client: main.clientId },
      });
    }
    try {
      await this.leases?.endLeasesOfGrant(id, 'grant_revoked');
    } catch (err) {
      // The grant is revoked: its agent can no longer use the lease, which still ends on time.
      log.warn(`could not end the leases of revoked sign-in ${id}: ${(err as Error).message}`);
    }
    return changed.count > 0;
  }

  /** The caller's own live sign-ins in their organisation, most recently used first. */
  async listGrants(p: Principal): Promise<GrantSummary[]> {
    if (p.actor.type !== 'user') return [];
    const rows: GrantRow[] = await this.db.oAuthGrant.findMany({
      where: {
        organizationId: p.orgId,
        userId: p.actor.id,
        rotatedFrom: null,
        revokedAt: null,
      },
      orderBy: { lastUsedAt: 'desc' },
      take: 200,
    });
    const now = this.now();
    const live = rows.filter((r) => this.isLive(r, now));
    const clients = await this.db.oAuthClient.findMany({
      where: { id: { in: [...new Set(live.map((r) => r.clientId))] } },
      select: { id: true, name: true },
    });
    const names = new Map(clients.map((c: { id: string; name: string }) => [c.id, c.name]));
    return live.map((r) => ({
      id: r.id,
      clientId: r.clientId,
      clientName: (names.get(r.clientId) as string | undefined) ?? 'Unregistered agent',
      userId: r.userId,
      scopes: asPermissions(r.scopes),
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: r.lastUsedAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
    }));
  }

  /**
   * Revokes grant `grantId` for `p`: their own, or any in their organisation for someone who
   * manages its members. False (the route's 404) for anything else: unknown, revoked, another
   * organisation's, a colleague's, or a spent refresh row's id.
   */
  async revokeGrantFor(p: Principal, grantId: string): Promise<boolean> {
    const grant: GrantRow | null = await this.db.oAuthGrant.findFirst({
      where: { id: grantId, organizationId: p.orgId, rotatedFrom: null, revokedAt: null },
    });
    if (!grant) return false;
    const own = p.actor.type === 'user' && grant.userId === p.actor.id;
    if (!own && !can(p, 'members:manage')) return false;
    return this.revokeGrant(grant.id, own ? 'user' : 'admin');
  }

  /**
   * After a user's access changed (UserService's revocation hook, SSO's membership change): every
   * grant of theirs in an organisation they no longer belong to, or all of them once they are not
   * active, is revoked (its leases end `grant_revoked`), and their agent leases taken without a
   * grant there end too (`user_not_active`). A role change or a new password keeps everything:
   * the role is read on every use.
   */
  async reconcileUser(userId: string): Promise<{ revoked: number; ended: number }> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { status: true, platformAdmin: true },
    });
    const active = !!user && user.status === 'active';
    const memberOf: string[] = active
      ? (
          await this.db.membership.findMany({
            where: { userId },
            select: { organizationId: true },
          })
        ).map((m: { organizationId: string }) => m.organizationId)
      : [];
    const grants = await this.db.oAuthGrant.findMany({
      where: {
        userId,
        rotatedFrom: null,
        revokedAt: null,
        ...(memberOf.length > 0 ? { organizationId: { notIn: memberOf } } : {}),
      },
      select: { id: true },
    });
    let revoked = 0;
    for (const g of grants) if (await this.revokeGrant(g.id, 'user_departed')) revoked++;
    let ended = 0;
    try {
      // An active platform admin acts in every organisation, member or not: their key-taken
      // agent leases stay (grants need a membership, so theirs went above).
      if (!(active && user?.platformAdmin)) {
        ended = (await this.leases?.endAgentLeasesOf(userId, memberOf, 'user_not_active')) ?? 0;
      }
    } catch (err) {
      log.warn(`could not end the agent leases of user ${userId}: ${(err as Error).message}`);
    }
    if (revoked > 0 || ended > 0) {
      log.info(
        `user ${userId} left: revoked ${revoked} agent sign-in(s), ended ${ended} agent lease(s)`,
      );
    }
    return { revoked, ended };
  }

  // ── Housekeeping ───

  /**
   * Deletes what can no longer be used: consent requests past their time, expired access tokens,
   * spent refresh rows older than the idle window, grants past their limits or revoked a day ago
   * (with their spent rows), and clients unused for 30 days.
   */
  async prune(): Promise<void> {
    const now = this.now();
    const t = now.getTime();
    await this.pruneAuthorizations(now);
    await this.db.oAuthAccessToken.deleteMany({ where: { expiresAt: { lt: now } } });
    await this.db.oAuthGrant.deleteMany({
      where: { rotatedFrom: { not: null }, createdAt: { lt: new Date(t - this.idleMs) } },
    });
    const dead = await this.db.oAuthGrant.findMany({
      where: {
        rotatedFrom: null,
        OR: [
          { expiresAt: { lt: now } },
          { createdAt: { lt: new Date(t - this.maxMs) } },
          { lastUsedAt: { lt: new Date(t - this.idleMs) } },
          { revokedAt: { lt: new Date(t - REVOKED_KEPT_MS) } },
        ],
      },
      select: { id: true },
      take: 500,
    });
    if (dead.length > 0) {
      const ids = dead.map((d: { id: string }) => d.id);
      await this.db.oAuthAccessToken.deleteMany({ where: { grantId: { in: ids } } });
      await this.db.oAuthGrant.deleteMany({
        where: { OR: [{ id: { in: ids } }, { rotatedFrom: { in: ids } }] },
      });
    }
    await this.dropUnusedClients(now);
  }

  start(intervalMs = 10 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.prune().catch((err) => log.warn(`OAuth housekeeping failed: ${err?.message ?? err}`));
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
