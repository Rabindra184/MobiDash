import { ConnectionState } from '@xenon-device-management/core';

/**
 * Duplicate identity (DEV-013, XEN-104). `Device` rows are keyed by `(udid, host)`, so a phone
 * that two Nodes report at once, or that one Node reports while another's row still holds a lease
 * on it, is two rows. Handing out either would put two sessions on one phone, so a real device is
 * granted only when no other row of its udid in the organisation has a claim on the phone: its
 * Node reports it now (in any connection state but DISCONNECTED), or a lease or reservation on it
 * is still active.
 *
 * Moving a phone from one Node to another is not a conflict: the old row is DISCONNECTED and, once
 * its lease (if any) has ended, no longer a claim. Emulators are exempt: `emulator-5554` on two
 * hosts is two different devices. The connection state is left as the Node reports it; the rule
 * applies where leases are granted, so no interleaving of reports and grants can get past it.
 *
 * Scoped to the organisation, like pool and group membership (ADR-0020): a Node of another
 * organisation cannot take this organisation's phone out of service by reporting its udid. The
 * same phone in two organisations is therefore not detected (docs/spec/security.md).
 */

/** True when the row aliased `alias` may be granted as far as duplicate identity goes. */
export function noDuplicateClaim(alias: string): string {
  return `(COALESCE(${alias}."deviceType", 'real') <> 'real' OR NOT EXISTS (
      SELECT 1 FROM "Device" twin
       WHERE twin.udid = ${alias}.udid AND twin.id <> ${alias}.id
         AND twin.organization_id = ${alias}.organization_id
         AND (twin.connection_state <> '${ConnectionState.DISCONNECTED}'
              OR EXISTS (SELECT 1 FROM device_leases twin_lease
                          WHERE twin_lease.device_id = twin.id
                            AND twin_lease.state = 'ACTIVE'))))`;
}

/** Ids of this organisation's devices that the rule above holds back, for the device list. */
export async function devicesWithDuplicateIdentity(
  db: any,
  organizationId: string,
): Promise<Set<string>> {
  const rows: { id: string }[] = await db.$queryRawUnsafe(
    `SELECT d.id FROM "Device" d
      WHERE d.organization_id = $1 AND NOT ${noDuplicateClaim('d')}`,
    organizationId,
  );
  return new Set(rows.map((r) => r.id));
}
