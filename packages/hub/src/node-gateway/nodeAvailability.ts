/**
 * Whether anything new may be granted on a device: not while its Node is draining or revoked
 * (ADR-0063). One condition, used by every path that grants or asks whether it could grant.
 */
export function nodeTakesWork(device: string): string {
  return `NOT EXISTS (SELECT 1 FROM nodes held
                        WHERE held.id = ${device}.node_id
                          AND (held.drained_at IS NOT NULL OR held.revoked_at IS NOT NULL))`;
}
