export interface WebhookConfigRecord {
  id: string;
  url: string;
  type: string;
  events: string;
  active: boolean;
  payloadTemplate?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class WebhookRegistry {
  constructor(private prisma: any) {}

  async create(
    url: string,
    events: string[],
    type: string = 'generic',
    payloadTemplate?: string,
  ): Promise<WebhookConfigRecord> {
    if (!url || !events || events.length === 0) {
      throw new Error('url and at least one event are required');
    }

    return this.prisma.webhookConfig.create({
      data: {
        url,
        events: JSON.stringify(events),
        type,
        payloadTemplate: payloadTemplate ?? null,
        active: true,
      },
    });
  }

  async list(): Promise<WebhookConfigRecord[]> {
    return this.prisma.webhookConfig.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async getById(id: string): Promise<WebhookConfigRecord | null> {
    return this.prisma.webhookConfig.findUnique({ where: { id } });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.webhookConfig.delete({ where: { id } });
  }

  async toggleActive(id: string, active: boolean): Promise<WebhookConfigRecord> {
    return this.prisma.webhookConfig.update({
      where: { id },
      data: { active },
    });
  }

  async findByEvent(eventType: string): Promise<WebhookConfigRecord[]> {
    const allActive = await this.prisma.webhookConfig.findMany({
      where: { active: true },
    });

    return allActive.filter((config: WebhookConfigRecord) => {
      try {
        const events = JSON.parse(config.events) as string[];
        return events.includes(eventType);
      } catch {
        return false;
      }
    });
  }
}
