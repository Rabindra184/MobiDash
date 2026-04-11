// packages/hub/src/reservation/DeviceBlockManager.ts

export class DeviceBlockManager {
  constructor(private prisma: any) {}

  async blockDevice(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { userBlocked: true },
    });
  }

  async unblockDevice(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { userBlocked: false },
    });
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
