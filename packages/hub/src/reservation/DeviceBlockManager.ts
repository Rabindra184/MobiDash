// packages/hub/src/reservation/DeviceBlockManager.ts
import { DeviceAdminService } from '../device/DeviceAdminService';

/**
 * Operator actions on one device behind /xenon/api/devices. Blocking is the MAINTENANCE state
 * of the device state machine, so a blocked device is never leased.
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
  async blockDevice(udid: string, reason?: string): Promise<void> {
    await this.admin.enterMaintenance(udid, reason);
  }

  async unblockDevice(udid: string): Promise<void> {
    await this.admin.exitMaintenance(udid);
  }

  async quarantineDevice(udid: string, reason: string): Promise<void> {
    await this.admin.quarantine(udid, reason);
  }

  async unquarantineDevice(udid: string): Promise<void> {
    await this.admin.unquarantine(udid);
  }

  async updateTags(udid: string, tags: string[]): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { tags: JSON.stringify(tags) },
    });
  }

  async getTags(udid: string): Promise<string[]> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    if (!device.tags) return [];
    try {
      return JSON.parse(device.tags);
    } catch {
      return [];
    }
  }
}
