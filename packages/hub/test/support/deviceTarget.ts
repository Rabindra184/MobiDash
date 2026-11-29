import type { DeviceTarget } from '../../src/device/DeviceAdminService';

/**
 * The organisation's newest device with `udid`, as an operator change names it (by Device.id).
 * An unknown device gets an id that matches no row, so the change is refused as not found.
 */
export async function targetOf(db: any, orgId: string, udid: string): Promise<DeviceTarget> {
  const device = await db.device.findFirst({
    where: { udid, organizationId: orgId },
    orderBy: { updatedAt: 'desc' },
    select: { id: true },
  });
  return { deviceId: device?.id ?? `missing-${udid}`, udid };
}
