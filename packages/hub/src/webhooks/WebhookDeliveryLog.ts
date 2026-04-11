export class WebhookDeliveryLog {
  constructor(private prisma: any) {}

  async createEntry(webhookId: string, eventType: string, payload: any): Promise<string> {
    const entry = await this.prisma.webhookDelivery.create({
      data: {
        webhookId,
        eventType,
        payload: JSON.stringify(payload),
        status: 'pending',
        attempts: 0,
      },
    });
    return entry.id;
  }

  async logAttempt(webhookId: string, attempt: number): Promise<void> {
    await this.prisma.webhookDelivery
      .update({
        where: { id: webhookId },
        data: {
          attempts: attempt,
          lastAttemptAt: new Date(),
        },
      })
      .catch(() => {
        /* entry may not exist in stub flows */
      });
  }

  async markSuccess(webhookId: string, responseCode: number): Promise<void> {
    await this.prisma.webhookDelivery
      .update({
        where: { id: webhookId },
        data: {
          status: 'success',
          responseCode,
          lastAttemptAt: new Date(),
        },
      })
      .catch(() => {});
  }

  async markFailed(webhookId: string, errorMessage: string): Promise<void> {
    await this.prisma.webhookDelivery
      .update({
        where: { id: webhookId },
        data: {
          status: 'failed',
          errorMessage,
          lastAttemptAt: new Date(),
        },
      })
      .catch(() => {});
  }

  async getDeliveriesForWebhook(webhookId: string, limit: number = 50): Promise<any[]> {
    return this.prisma.webhookDelivery.findMany({
      where: { webhookId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}
