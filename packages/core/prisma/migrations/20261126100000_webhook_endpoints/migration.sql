-- v1 webhooks: endpoints, a delivery outbox and the device-event trigger (docs/adr/0028).

-- CreateTable
CREATE TABLE "webhook_endpoints" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "format" TEXT NOT NULL DEFAULT 'json',
    "template" TEXT,
    "events" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "disabled_reason" TEXT,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "failing_since" TIMESTAMP(3),
    "paused_until" TIMESTAMP(3),
    "last_success_at" TIMESTAMP(3),
    "last_failure_at" TIMESTAMP(3),
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "endpoint_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_until" TIMESTAMP(3),
    "claim_token" TEXT,
    "last_attempt_at" TIMESTAMP(3),
    "response_status" INTEGER,
    "error" TEXT,
    "delivered_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "webhook_endpoints_organization_id_idx" ON "webhook_endpoints"("organization_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_endpoint_id_status_idx" ON "webhook_deliveries"("endpoint_id", "status");

-- CreateIndex
CREATE INDEX "webhook_deliveries_endpoint_id_created_at_idx" ON "webhook_deliveries"("endpoint_id", "created_at");

-- AddForeignKey
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_fkey" FOREIGN KEY ("endpoint_id") REFERENCES "webhook_endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ── Enqueue (docs/adr/0028) ───────────────────────────────────────────────────────────────────
-- One delivery row per active endpoint of the organisation that subscribes to the event, in the
-- caller's transaction, so an event is queued exactly when the change it reports commits. It
-- only inserts (never updates an endpoint row, which would lock it inside every lease
-- transaction), returns at once when nothing subscribes, and never fails its caller: an error is
-- a warning in the database log and the event is lost, not the change. An endpoint with 1000
-- deliveries waiting gets no more until its backlog drains.
CREATE FUNCTION "xenon_webhook_enqueue"(org text, ev text, payload jsonb) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  queued integer := 0;
  event_id text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "webhook_endpoints" e
                  WHERE e.organization_id = org AND e.active AND ev = ANY(e.events)) THEN
    RETURN 0;
  END IF;
  BEGIN
    event_id := gen_random_uuid()::text;
    INSERT INTO "webhook_deliveries" (id, organization_id, endpoint_id, event_id, event, payload,
                                      status, attempts, next_attempt_at, created_at)
    SELECT gen_random_uuid()::text, org, e.id, event_id, ev, payload, 'pending', 0,
           (now() AT TIME ZONE 'utc'), (now() AT TIME ZONE 'utc')
      FROM "webhook_endpoints" e
     WHERE e.organization_id = org AND e.active AND ev = ANY(e.events)
       AND (SELECT count(*) FROM (SELECT 1 FROM "webhook_deliveries" d
                                   WHERE d.endpoint_id = e.id AND d.status IN ('pending', 'sending')
                                   LIMIT 1000) backlog) < 1000;
    GET DIAGNOSTICS queued = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'xenon_webhook_enqueue(%, %): %', org, ev, SQLERRM;
    RETURN 0;
  END;
  RETURN queued;
END;
$$;

-- Device events from the history every state change already writes (DEV-010), so no writer can
-- forget one. device_new: the device leaves DISCONNECTED (or first appears connected);
-- device_offline: it becomes DISCONNECTED; device_quarantined: it enters QUARANTINED. A locked
-- or unauthorised phone (NOT_READY) is neither: it would flap with every lock and unlock.
CREATE FUNCTION "device_events_webhooks"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ev text;
  d record;
BEGIN
  IF NEW.kind = 'connection' THEN
    IF NEW.to_state = 'DISCONNECTED' AND NEW.from_state IS NOT NULL
       AND NEW.from_state <> 'DISCONNECTED' THEN
      ev := 'device_offline';
    ELSIF NEW.to_state <> 'DISCONNECTED'
          AND (NEW.from_state IS NULL OR NEW.from_state = 'DISCONNECTED') THEN
      ev := 'device_new';
    END IF;
  ELSIF NEW.kind = 'lifecycle' AND NEW.to_state = 'QUARANTINED'
        AND NEW.from_state IS DISTINCT FROM 'QUARANTINED' THEN
    ev := 'device_quarantined';
  END IF;
  IF ev IS NULL OR NOT EXISTS (SELECT 1 FROM "webhook_endpoints" e
                                WHERE e.organization_id = NEW.organization_id AND e.active
                                  AND ev = ANY(e.events)) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT dv.udid, dv.name, dv.host, dv.platform, dv.sdk, dv.model, dv.manufacturer,
           dv.state_reason, n.name AS node_name
      INTO d
      FROM "Device" dv LEFT JOIN "nodes" n ON n.id = dv.node_id
     WHERE dv.id = NEW.device_id;
    -- The plugin's names first (udid, name, host, platform); a value not known is empty text.
    PERFORM "xenon_webhook_enqueue"(NEW.organization_id, ev, jsonb_build_object(
      'udid', COALESCE(d.udid, ''),
      'name', COALESCE(d.name, ''),
      'host', COALESCE(d.host, ''),
      'platform', lower(COALESCE(d.platform, '')),
      'deviceId', NEW.device_id,
      'osVersion', COALESCE(d.sdk, ''),
      'model', COALESCE(d.model, ''),
      'manufacturer', COALESCE(d.manufacturer, ''),
      'nodeName', COALESCE(d.node_name, ''),
      'reason', CASE WHEN ev = 'device_quarantined'
                     THEN COALESCE(NULLIF(NEW.reason, ''), d.state_reason, '') ELSE '' END,
      'time', to_char(NEW.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'device_events_webhooks(%): %', NEW.device_id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "device_events_webhooks"
  AFTER INSERT ON "device_events"
  FOR EACH ROW EXECUTE FUNCTION "device_events_webhooks"();

-- The worker's claim: due deliveries, one partial index rather than a scan of delivered rows.
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries"("next_attempt_at")
  WHERE status IN ('pending', 'sending');
