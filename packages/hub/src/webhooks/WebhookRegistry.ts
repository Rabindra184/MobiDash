import { DEFAULT_ORG_ID } from '../auth/principal';

export interface WebhookConfigRecord {
  id: string;
  url: string;
  type: string;
  events: string;
  active: boolean;
  payloadTemplate?: string | null;
  organizationId?: string;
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
    organizationId: string = DEFAULT_ORG_ID,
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
        organizationId,
      },
    });
  }

  /** Without `organizationId`, every organisation's hooks (internal use only). */
  async list(organizationId?: string): Promise<WebhookConfigRecord[]> {
    return this.prisma.webhookConfig.findMany({
      where: organizationId ? { organizationId } : undefined,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Null when the hook does not exist in that organisation. */
  async getById(id: string, organizationId: string): Promise<WebhookConfigRecord | null> {
    return this.prisma.webhookConfig.findFirst({ where: { id, organizationId } });
  }

  /** Deletes within one organisation; false when no such hook is in it. */
  async delete(id: string, organizationId?: string): Promise<boolean> {
    const { count } = await this.prisma.webhookConfig.deleteMany({
      where: organizationId ? { id, organizationId } : { id },
    });
    return count > 0;
  }

  /** Null when the hook does not exist in that organisation. */
  async toggleActive(
    id: string,
    active: boolean,
    organizationId: string,
  ): Promise<WebhookConfigRecord | null> {
    const { count } = await this.prisma.webhookConfig.updateMany({
      where: { id, organizationId },
      data: { active },
    });
    return count > 0 ? this.getById(id, organizationId) : null;
  }

  async findByEvent(eventType: string, organizationId?: string): Promise<WebhookConfigRecord[]> {
    const allActive = await this.prisma.webhookConfig.findMany({
      where: organizationId ? { active: true, organizationId } : { active: true },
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
