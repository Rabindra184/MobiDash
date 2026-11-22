// packages/hub/src/reservation/DeviceBlockManager.ts
import { DeviceAdminService } from '../device/DeviceAdminService';

/**
 * Operator actions on one device behind /xenon/api/devices, within one organisation. Blocking is
 * the MAINTENANCE state of the device state machine, so a blocked device is never leased.
 */
export class DeviceBlockManager {
  private readonly admin: DeviceAdminService;

  constructor(
    private prisma: any,
    admin?: DeviceAdminService,
  ) {
    this.admin = admin ?? new DeviceAdminService(prisma);
  }

  /** Throws DeviceStateConflictError while the device is leased, executing or reserved. */
  async blockDevice(orgId: string, udid: string, reason?: string): Promise<void> {
    await this.admin.enterMaintenance(orgId, udid, reason);
  }

  async unblockDevice(orgId: string, udid: string): Promise<void> {
    await this.admin.exitMaintenance(orgId, udid);
  }

  async quarantineDevice(orgId: string, udid: string, reason: string): Promise<void> {
    await this.admin.quarantine(orgId, udid, reason);
  }

  async unquarantineDevice(orgId: string, udid: string): Promise<void> {
    await this.admin.unquarantine(orgId, udid);
  }

  async updateTags(orgId: string, udid: string, tags: string[]): Promise<void> {
    const device = await this.findInOrg(orgId, udid);
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { tags: JSON.stringify(tags) },
    });
  }

  async getTags(orgId: string, udid: string): Promise<string[]> {
    const device = await this.findInOrg(orgId, udid);
    if (!device) throw new Error(`Device not found: ${udid}`);

    if (!device.tags) return [];
    try {
      return JSON.parse(device.tags);
    } catch {
      return [];
    }
  }

  /** Another organisation's udid is "not found", like one that does not exist. */
  private findInOrg(orgId: string, udid: string): Promise<any> {
    return this.prisma.device.findFirst({
      where: { udid, organizationId: orgId },
      orderBy: { updatedAt: 'desc' },
    });
  }
}
