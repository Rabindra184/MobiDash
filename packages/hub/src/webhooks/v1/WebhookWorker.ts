import { randomUUID } from 'crypto';
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../../audit/AuditService';
import { bodyOf } from './events';
import { postOnce, signatureOf, type OutboundOptions, type OutboundResult } from './outbound';

const log = createLogger('WebhookWorker');

const NOW = `(now() AT TIME ZONE 'utc')`;

export interface EndpointForSend {
  id: string;
  organizationId: string;
  url: string;
  secret: string;
  format: string;
  template: string | null;
}

export interface DeliveryForSend {
  id: string;
  eventId: string;
  event: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export type Sender = (
  req: { url: string; body: string; headers: Record<string, string> },
  options: OutboundOptions,
) => Promise<OutboundResult>;

/** The bytes and headers of one delivery: the same for the worker and for a test send. */
export function requestFor(
  endpoint: EndpointForSend,
  delivery: DeliveryForSend,
  options: { test?: boolean; now?: Date } = {},
): { url: string; body: string; headers: Record<string, string> } {
  const body = JSON.stringify(
    bodyOf({
      format: endpoint.format,
      template: endpoint.template,
      event: delivery.event,
      eventId: delivery.eventId,
      occurredAt: delivery.createdAt,
      payload: delivery.payload,
    }),
  );
  const timestamp = Math.floor((options.now ?? new Date()).getTime() / 1000);
  return {
    url: endpoint.url,
    body,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Xenon-Webhooks/1',
      'X-Xenon-Event': delivery.event,
      'X-Xenon-Event-Id': delivery.eventId,
      'X-Xenon-Delivery-Id': delivery.id,
      'X-Xenon-Signature': signatureOf(endpoint.secret, timestamp, body),
      ...(options.test && { 'X-Xenon-Test': 'true' }),
    },
  };
}

export interface WebhookWorkerOptions {
  db: any;
  allowPrivate: boolean;
  audit?: AuditSink;
  send?: Sender;
  /** How often due deliveries are looked for. */
  pollMs?: number;
  /** Deliveries claimed per look, and per endpoint within that. */
  batch?: number;
  perEndpoint?: number;
  /** Attempts before a delivery is given up. */
  maxAttempts?: number;
  /** How long a claim lasts before another worker may take the delivery again. */
  claimMs?: number;
  /** Delivered and failed rows are deleted after this many days. */
  retentionDays?: number;
  /** An endpoint failing for this long without one success is turned off. */
  disableAfterMs?: number;
  random?: () => number;
}

/** Retry n of a delivery waits about 30 s × 2^(n-1), at most an hour, give or take a fifth. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** After three failures in a row an endpoint rests 30 s, doubling to at most 15 minutes. */
export function endpointPauseMs(consecutiveFailures: number): number | null {
  if (consecutiveFailures < 3) return null;
  return Math.min(30_000 * 2 ** (consecutiveFailures - 3), 900_000);
}

/**
 * Sends queued deliveries (ADR-0028). Each look claims due rows with `FOR UPDATE SKIP LOCKED`
 * and a claim token, commits, and only then POSTs, so no transaction is held across the network
 * and two Hubs never send one claim twice. A claim not finished in time (a Hub that died
 * mid-send) is taken again: delivery is at least once, and the event id lets a receiver drop the
 * repeat. Several deliveries of one endpoint are sent side by side and may arrive out of order.
 */
export class WebhookWorker {
  private readonly db: any;
  private readonly send: Sender;
  private readonly opts: Required<
    Pick<
      WebhookWorkerOptions,
      | 'pollMs'
      | 'batch'
      | 'perEndpoint'
      | 'maxAttempts'
      | 'claimMs'
      | 'retentionDays'
      | 'disableAfterMs'
    >
  >;
  private timer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private readonly controllers = new Set<AbortController>();

  constructor(private readonly options: WebhookWorkerOptions) {
    this.db = options.db;
    this.send = options.send ?? postOnce;
    this.opts = {
      pollMs: options.pollMs ?? 1_000,
      batch: options.batch ?? 20,
      perEndpoint: options.perEndpoint ?? 5,
      maxAttempts: options.maxAttempts ?? 8,
      claimMs: options.claimMs ?? 60_000,
      retentionDays: options.retentionDays ?? 7,
      disableAfterMs: options.disableAfterMs ?? 72 * 3_600_000,
    };
  }

  start(): void {
    this.stopping = false;
    const loop = () => {
      if (this.stopping) return;
      this.running = this.tick()
        .catch((err) => log.warn(`Webhook delivery look failed: ${(err as Error).message}`))
        .finally(() => {
          if (!this.stopping) this.timer = setTimeout(loop, this.opts.pollMs);
        });
    };
    this.timer = setTimeout(loop, this.opts.pollMs);
    const sweep = () =>
      void this.sweep().catch((err) => log.warn(`Webhook sweep failed: ${(err as Error).message}`));
    this.sweepTimer = setInterval(sweep, 10 * 60_000);
    this.sweepTimer.unref?.();
  }

  /** Stop looking; requests in flight are dropped and their claims run out, to be sent again. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = this.sweepTimer = null;
    for (const c of this.controllers) c.abort();
    await this.running.catch(() => undefined);
  }

  /** Claim what is due and send it. Returns how many deliveries were attempted. */
  async tick(): Promise<number> {
    const token = randomUUID();
    const claimed: any[] = await this.db.$queryRawUnsafe(
      `WITH due AS (
         SELECT d.id, d.endpoint_id, d.created_at
           FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
          WHERE ((d.status = 'pending' AND d.next_attempt_at <= ${NOW})
              OR (d.status = 'sending' AND d.claimed_until <= ${NOW}))
            AND e.active AND (e.paused_until IS NULL OR e.paused_until <= ${NOW})
       ), ranked AS (
         SELECT id, row_number() OVER (PARTITION BY endpoint_id ORDER BY created_at, id) AS n
           FROM due
       ), locked AS (
         SELECT d.id FROM webhook_deliveries d
          WHERE d.id IN (SELECT id FROM ranked WHERE n <= $1)
            AND ((d.status = 'pending' AND d.next_attempt_at <= ${NOW})
              OR (d.status = 'sending' AND d.claimed_until <= ${NOW}))
          ORDER BY d.created_at, d.id
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d
          SET status = 'sending', claim_token = $3, attempts = d.attempts + 1,
              claimed_until = ${NOW} + ($4::double precision * interval '1 millisecond'),
              last_attempt_at = ${NOW}
         FROM locked
        WHERE d.id = locked.id
       RETURNING d.id, d.endpoint_id AS "endpointId", d.event_id AS "eventId", d.event,
                 d.payload, d.attempts, d.created_at AS "createdAt"`,
      this.opts.perEndpoint,
      this.opts.batch,
      token,
      this.opts.claimMs,
    );
    if (claimed.length === 0) return 0;
    const endpoints = new Map<string, any>(
      (
        await this.db.webhookEndpoint.findMany({
          where: { id: { in: [...new Set(claimed.map((c) => c.endpointId))] } },
        })
      ).map((e: any) => [e.id, e]),
    );
    await Promise.all(
      claimed.map((delivery) => this.deliver(endpoints.get(delivery.endpointId), delivery, token)),
    );
    return claimed.length;
  }

  private async deliver(endpoint: any, delivery: any, token: string): Promise<void> {
    if (!endpoint) return; // Deleted while claimed: its deliveries went with it.
    const controller = new AbortController();
    this.controllers.add(controller);
    let result: OutboundResult;
    try {
      result = await this.send(requestFor(endpoint, delivery), {
        allowPrivate: this.options.allowPrivate,
        signal: controller.signal,
      } as OutboundOptions);
    } finally {
      this.controllers.delete(controller);
    }
    // A Hub shutting down is no endpoint's failure: the claim runs out and it is sent again.
    if (this.stopping) return;
    if (result.ok) {
      await this.db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET status = 'delivered', delivered_at = ${NOW},
                response_status = $3, error = NULL, claim_token = NULL, claimed_until = NULL
          WHERE id = $1 AND claim_token = $2`,
        delivery.id,
        token,
        result.status,
      );
      await this.db.$executeRawUnsafe(
        `UPDATE webhook_endpoints SET consecutive_failures = 0, failing_since = NULL,
                paused_until = NULL, last_success_at = ${NOW}
          WHERE id = $1`,
        endpoint.id,
      );
      return;
    }
    const retry = result.retryable && delivery.attempts < this.opts.maxAttempts;
    // An endpoint turned off while this was in flight gets no retry: it gave up its queue.
    await this.db.$executeRawUnsafe(
      `UPDATE webhook_deliveries d
          SET status = CASE WHEN $3 AND e.active THEN 'pending' ELSE 'failed' END,
              error = CASE WHEN $3 AND NOT e.active THEN 'endpoint_disabled' ELSE $5 END,
              response_status = $4, claim_token = NULL, claimed_until = NULL,
              next_attempt_at = ${NOW} + ($6::double precision * interval '1 millisecond')
         FROM webhook_endpoints e
        WHERE d.id = $1 AND d.claim_token = $2 AND e.id = d.endpoint_id`,
      delivery.id,
      token,
      retry,
      result.status,
      result.error,
      retry ? retryDelayMs(delivery.attempts, this.options.random) : 0,
    );
    const [health]: any[] = await this.db.$queryRawUnsafe(
      `UPDATE webhook_endpoints
          SET consecutive_failures = consecutive_failures + 1,
              failing_since = COALESCE(failing_since, ${NOW}), last_failure_at = ${NOW}
        WHERE id = $1
       RETURNING consecutive_failures AS "failures",
                 (failing_since <= ${NOW} - ($2::double precision * interval '1 millisecond'))
                   AS "tooLong"`,
      endpoint.id,
      this.opts.disableAfterMs,
    );
    if (!health) return;
    const pause = endpointPauseMs(health.failures);
    if (pause !== null) {
      await this.db.$executeRawUnsafe(
        `UPDATE webhook_endpoints
            SET paused_until = ${NOW} + ($2::double precision * interval '1 millisecond')
          WHERE id = $1`,
        endpoint.id,
        pause,
      );
    }
    if (health.tooLong) await this.disable(endpoint);
  }

  /** Turn off an endpoint that has failed for days; what it still had queued is given up. */
  private async disable(endpoint: any): Promise<void> {
    const { count } = await this.db.webhookEndpoint.updateMany({
      where: { id: endpoint.id, active: true },
      data: { active: false, disabledReason: 'failing', pausedUntil: null },
    });
    if (count === 0) return;
    await this.db.webhookEndpointDelivery.updateMany({
      where: { endpointId: endpoint.id, status: 'pending' },
      data: { status: 'failed', error: 'endpoint_disabled' },
    });
    log.warn(`Webhook ${endpoint.id} turned off: every delivery failed for too long`);
    await this.options.audit?.record({
      orgId: endpoint.organizationId,
      action: 'webhook.disable',
      target: { type: 'webhook', id: endpoint.id },
      actor: { type: 'system', id: 'webhook-worker' },
      reason: 'failing',
    });
  }

  /**
   * Give up what a turned-off endpoint still holds (a claim a dead Hub left), then delete
   * delivered and failed rows older than the retention, a batch at a time. Returns how many rows
   * were deleted.
   */
  async sweep(): Promise<number> {
    await this.db.$executeRawUnsafe(
      `UPDATE webhook_deliveries d SET status = 'failed', error = 'endpoint_disabled',
              claim_token = NULL, claimed_until = NULL
         FROM webhook_endpoints e
        WHERE e.id = d.endpoint_id AND NOT e.active
          AND (d.status = 'pending' OR (d.status = 'sending' AND d.claimed_until <= ${NOW}))`,
    );
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const deleted: number = await this.db.$executeRawUnsafe(
        `DELETE FROM webhook_deliveries WHERE id IN (
           SELECT id FROM webhook_deliveries
            WHERE status IN ('delivered', 'failed')
              AND created_at < ${NOW} - ($1::double precision * interval '1 day')
            LIMIT 5000)`,
        this.opts.retentionDays,
      );
      total += deleted;
      if (deleted < 5000) break;
    }
    return total;
  }
}
