import { createLogger } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { WebhookRegistry, WebhookConfigRecord } from './WebhookRegistry';
import { WebhookDeliveryLog } from './WebhookDeliveryLog';

const log = createLogger('WebhookDispatcher');

const MAX_RETRIES = 3;
const DEFAULT_BACKOFF_BASE_MS = 1000;

type HttpPostFn = (
  url: string,
  body: any,
  headers?: Record<string, string>,
) => Promise<{ status: number }>;

interface WebhookDispatcherOptions {
  backoffBaseMs?: number;
}

export class WebhookDispatcher {
  private readonly backoffBaseMs: number;

  constructor(
    private registry: WebhookRegistry,
    private httpPost: HttpPostFn,
    private deliveryLog: WebhookDeliveryLog,
    options: WebhookDispatcherOptions = {},
  ) {
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  }

  async dispatch(eventType: string, payload: Record<string, any>): Promise<void> {
    // Only the owning organisation's hooks hear an event; no orgId means the default organisation.
    const orgId: string = payload.orgId ?? DEFAULT_ORG_ID;
    const configs = (await this.registry.findByEvent(eventType, orgId)).filter(
      (c) => (c.organizationId ?? DEFAULT_ORG_ID) === orgId,
    );
    if (configs.length === 0) return;

    log.info(`Dispatching "${eventType}" to ${configs.length} webhook(s)`);

    await Promise.allSettled(
      configs.map((config) => this.deliverWithRetry(config, eventType, payload)),
    );
  }

  async deliverToUrl(
    url: string,
    type: string,
    eventType: string,
    payload: Record<string, any>,
  ): Promise<void> {
    const body =
      type === 'slack'
        ? this.formatSlackPayload(eventType, payload)
        : { event: eventType, payload, timestamp: new Date().toISOString() };

    await this.httpPost(url, body, { 'Content-Type': 'application/json' });
  }

  private async deliverWithRetry(
    config: WebhookConfigRecord,
    eventType: string,
    payload: Record<string, any>,
  ): Promise<void> {
    let body: any;

    if (config.payloadTemplate) {
      const substituted = this.substituteTemplate(config.payloadTemplate, {
        eventType,
        ...payload,
      });
      try {
        body = JSON.parse(substituted);
      } catch {
        body = { text: substituted };
      }
    } else if (config.type === 'slack') {
      body = this.formatSlackPayload(eventType, payload);
    } else {
      body = {
        event: eventType,
        payload,
        timestamp: new Date().toISOString(),
        source: 'xenon-orchestrator',
      };
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this.deliveryLog.logAttempt(config.id, attempt);
        const response = await this.httpPost(config.url, body, {
          'Content-Type': 'application/json',
        });
        await this.deliveryLog.markSuccess(config.id, response.status);
        log.info(`Webhook delivered: ${eventType} -> ${config.url} (attempt ${attempt})`);
        return;
      } catch (err: any) {
        lastError = err;
        log.warn(
          `Webhook delivery failed (attempt ${attempt}/${MAX_RETRIES}): ${config.url} — ${err.message}`,
        );

        if (attempt < MAX_RETRIES && this.backoffBaseMs > 0) {
          const backoffMs = this.backoffBaseMs * Math.pow(2, attempt - 1);
          await this.sleep(backoffMs);
        }
      }
    }

    await this.deliveryLog.markFailed(config.id, lastError?.message ?? 'Unknown error');
    log.error(
      `Webhook delivery failed after ${MAX_RETRIES} attempts: ${eventType} -> ${config.url}`,
    );
  }

  formatSlackPayload(eventType: string, payload: Record<string, any>): any {
    let text = '';
    let color = '#36a64f';

    switch (eventType) {
      case 'device.offline':
        text = `*Device Offline*: ${payload.udid} (${payload.host})`;
        color = '#ff0000';
        break;
      case 'device.online':
        text = `*Device Online*: ${payload.udid} (${payload.host})`;
        color = '#36a64f';
        break;
      case 'session.start':
        text = `*Session Started*: ${payload.sessionId} on ${payload.udid}`;
        break;
      case 'session.end':
        text = `*Session Ended*: ${payload.sessionId}`;
        break;
      case 'session.fail':
        text = `*Session Failed*: ${payload.sessionId}\nReason: ${payload.failureReason ?? 'unknown'}`;
        color = '#ff0000';
        break;
      case 'node.register':
        text = `*Node Registered*: ${payload.nodeId} (${payload.host})`;
        break;
      case 'node.dead':
        text = `*Node Dead*: ${payload.nodeId} — missed heartbeats`;
        color = '#ff0000';
        break;
      default:
        text = `*${eventType}*\n${JSON.stringify(payload, null, 2)}`;
    }

    return {
      attachments: [
        {
          color,
          text,
          fields: Object.keys(payload).map((k) => ({
            title: k,
            value: typeof payload[k] === 'object' ? JSON.stringify(payload[k]) : String(payload[k]),
            short: true,
          })),
          footer: 'Xenon Orchestrator',
          ts: Math.floor(Date.now() / 1000),
        },
      ],
    };
  }

  substituteTemplate(template: string, data: Record<string, any>): string {
    return template.replace(/\{\{([^}]+)\}\}/g, (_match, key) => {
      const keys = key.trim().split('.');
      let value: any = data;
      for (const k of keys) {
        value = value?.[k];
      }
      return value !== undefined ? String(value) : `{{${key}}}`;
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
