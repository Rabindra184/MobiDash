export type SsoRole = 'org_admin' | 'engineer' | 'viewer';

// Highest first. Deliberately a closed list: whatever a role map or a token says, the result is
// never platform_admin, so SSO cannot mint a platform administrator.
const RANK: SsoRole[] = ['org_admin', 'engineer', 'viewer'];

/**
 * The Xenon role for the `roles` claim of an Entra token, through the organisation's stored map
 * (app-role value to Xenon role). The highest mapped role wins; null when none maps. Only the
 * claim is read: group membership and anything else in the token never grants a role.
 */
export function mapRole(claimRoles: string[], roleMap: Record<string, SsoRole>): SsoRole | null {
  let best = -1;
  for (const claim of claimRoles) {
    if (!Object.prototype.hasOwnProperty.call(roleMap, claim)) continue;
    const rank = RANK.indexOf(roleMap[claim]);
    if (rank !== -1 && (best === -1 || rank < best)) best = rank;
  }
  return best === -1 ? null : RANK[best];
}
