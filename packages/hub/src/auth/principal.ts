export type Role = 'platform_admin' | 'org_admin' | 'engineer' | 'viewer';

export type Permission =
  | 'devices:read'
  | 'streams:view'
  | 'artifacts:read'
  | 'streams:share'
  | 'apps:manage'
  | 'network_tunnels:use'
  | 'sessions:create'
  | 'devices:control'
  | 'reservations:own'
  | 'devices:maintain'
  | 'keys:manage_own'
  | 'keys:manage'
  | 'members:manage'
  | 'audit:read'
  | 'nodes:enroll'
  | 'webhooks:manage'
  | 'ai:manage'
  | 'healing:manage'
  | 'retention:manage'
  | 'sso:manage'
  | 'security:manage'
  | 'nodes:manage'
  | 'orgs:manage'
  | 'legacy:access';

export interface Principal {
  orgId: string;
  actor: { type: 'user' | 'service_account' | 'bootstrap'; id: string };
  role: Role;
  platformAdmin: boolean;
  scopes: Permission[] | 'all';
  keyId?: string;
  /**
   * Set when the credential is an API key limited to one team (ADR-0038): only that team counts
   * for what the principal sees and is granted.
   */
  teamId?: string;
  sessionId?: string;
  /**
   * When the credential that resolved to this principal stops working (an API key's expiry, a
   * browser session's absolute expiry), ms since the epoch; absent when it does not expire. What it
   * mints never outlives it (ADR-0015).
   */
  credentialExpiresAt?: number;
  via: 'cookie' | 'key' | 'bootstrap' | 'stream_token' | 'webdriver_token' | 'oauth';
  /**
   * Set only for a principal resolved from an agent's OAuth access token (ADR-0045): the grant it
   * belongs to. What the agent mints and the leases it takes stand on it.
   */
  grantId?: string;
  /** Set only for a principal resolved from a signed stream token (ADR-0015): what it may view. */
  stream?: StreamGrant;
}

/** What a stream token grants: viewing one device's screen. */
export interface StreamGrant {
  target: 'screen';
  /** The device id the token was minted for (the udid alone may name several). */
  deviceId?: string;
  udid?: string;
  use: 'own' | 'share';
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export const DEFAULT_ORG_ID = 'org_default';

export const BOOTSTRAP_PRINCIPAL: Principal = {
  orgId: DEFAULT_ORG_ID,
  actor: { type: 'bootstrap', id: 'bootstrap' },
  role: 'org_admin',
  platformAdmin: true,
  scopes: 'all',
  via: 'bootstrap',
};

const VIEWER: Permission[] = ['devices:read', 'streams:view', 'artifacts:read'];
const ENGINEER: Permission[] = [
  ...VIEWER,
  'sessions:create',
  'devices:control',
  'reservations:own',
  'keys:manage_own',
  'streams:share',
  'apps:manage',
  'network_tunnels:use',
];
const ORG_ADMIN: Permission[] = [
  ...ENGINEER,
  'devices:maintain',
  'keys:manage',
  'members:manage',
  'audit:read',
  'nodes:enroll',
  'webhooks:manage',
  'ai:manage',
  'healing:manage',
  'retention:manage',
  'sso:manage',
  'security:manage',
];

/**
 * What each role grants. `nodes:manage`, `orgs:manage` and `legacy:access` are held by no role;
 * only a platform admin has them. `platform_admin` is a flag on the user, not a membership role,
 * so it grants what an org admin does here.
 */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  viewer: VIEWER,
  engineer: ENGINEER,
  org_admin: ORG_ADMIN,
  platform_admin: ORG_ADMIN,
};

const PLATFORM_ADMIN_PERMISSIONS: Permission[] = [
  ...ORG_ADMIN,
  'nodes:manage',
  'orgs:manage',
  'legacy:access',
];

/**
 * The scopes an agent may be granted through OAuth (ADR-0045), by their permission names: what the
 * MCP tools need. Never an admin permission: an agent asks for everything listed, and a consent
 * page would otherwise hand an admin's whole role to it.
 */
export const OAUTH_SCOPES: readonly Permission[] = [
  'devices:read',
  'reservations:own',
  'sessions:create',
  'artifacts:read',
];

/** Every permission; what a platform admin holds. */
export const ALL_PERMISSIONS: readonly Permission[] = PLATFORM_ADMIN_PERMISSIONS;

/** True when the role (or platform admin) grants `perm` and the principal's scopes include it. */
export function can(p: Principal, perm: Permission): boolean {
  const granted =
    ROLE_PERMISSIONS[p.role].includes(perm) ||
    (p.platformAdmin && PLATFORM_ADMIN_PERMISSIONS.includes(perm));
  return granted && (p.scopes === 'all' || p.scopes.includes(perm));
}
