// What the Nodes page works out about a Node, apart from how it looks.

import type { DashboardNode } from './types';

/**
 * Whether a Node belongs under "Needs attention". One that is offline because it was drained or
 * revoked is offline on purpose (docs/adr/0063), as for lab alerts.
 */
export function needsAttention(
  node: Pick<DashboardNode, 'status' | 'drained_at' | 'revoked_at'>,
): boolean {
  if (node.status === 'healthy') return false;
  return !(node.status === 'offline' && (node.drained_at || node.revoked_at));
}
