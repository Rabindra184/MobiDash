export type Role = 'platform_admin' | 'org_admin' | 'engineer' | 'viewer';

export type Permission =
  | 'devices:read'
  | 'streams:view'
  | 'artifacts:read'
  | 'sessions:create'
  | 'devices:control'
  | 'reservations:own'
  | 'devices:maintain'
  | 'keys:manage_own'
  | 'keys:manage'
  | 'members:manage'
  | 'audit:read'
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
  sessionId?: string;
  via: 'cookie' | 'key' | 'bootstrap';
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
];
const ORG_ADMIN: Permission[] = [
  ...ENGINEER,
  'devices:maintain',
  'keys:manage',
  'members:manage',
  'audit:read',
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

/** Every permission; what a platform admin holds. */
export const ALL_PERMISSIONS: readonly Permission[] = PLATFORM_ADMIN_PERMISSIONS;

/** True when the role (or platform admin) grants `perm` and the principal's scopes include it. */
export function can(p: Principal, perm: Permission): boolean {
  const granted =
    ROLE_PERMISSIONS[p.role].includes(perm) ||
    (p.platformAdmin && PLATFORM_ADMIN_PERMISSIONS.includes(perm));
  return granted && (p.scopes === 'all' || p.scopes.includes(perm));
}
