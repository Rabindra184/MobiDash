-- XEN-101: a device's connection state (can its Node reach and use it?) is separate from its
-- operational lifecycle state (what is it doing?), and every change of either is recorded.

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "connection_changed_at" TIMESTAMP(3),
ADD COLUMN     "connection_state" TEXT NOT NULL DEFAULT 'DISCONNECTED';

-- Backfill, before the history trigger exists: these are starting states, not transitions.
-- Connected only when the Node's last report said ready, the device was not marked unreachable,
-- and its Node is online now. The next inventory corrects anything else within seconds.
UPDATE "Device" d
   SET connection_state = 'CONNECTED',
       connection_changed_at = (now() AT TIME ZONE 'utc')
 WHERE d.reported_ready
   AND d.lifecycle_state <> 'DISCONNECTED'
   AND EXISTS (SELECT 1 FROM "nodes" n WHERE n.id = d.node_id AND n.status = 'ONLINE');

-- DISCONNECTED and RECOVERING leave the operational machine. Each such device takes the state
-- its leases and pending cleanup imply. An active ownership lease counts even when overdue: the
-- lease sweeper then releases it through the state machine, which starts the owed cleanup.
UPDATE "Device" d
   SET lifecycle_state = CASE
         WHEN EXISTS (SELECT 1 FROM "device_leases" l
                       WHERE l.device_id = d.id AND l.kind = 'OWNERSHIP' AND l.state = 'ACTIVE')
           THEN 'LEASED'
         WHEN d.cleanup_id IS NOT NULL THEN 'CLEANUP'
         WHEN EXISTS (SELECT 1 FROM "device_leases" l
                       WHERE l.device_id = d.id AND l.kind = 'RESERVATION' AND l.state = 'ACTIVE')
           THEN 'RESERVED'
         ELSE 'AVAILABLE'
       END
 WHERE d.lifecycle_state IN ('DISCONNECTED', 'RECOVERING');

-- CreateTable
CREATE TABLE "device_events" (
    "id" BIGSERIAL NOT NULL,
    "organization_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" TEXT NOT NULL,
    "from_state" TEXT,
    "to_state" TEXT NOT NULL,
    "event" TEXT,
    "cause" TEXT,
    "actor_type" TEXT,
    "actor_id" TEXT,
    "ref" TEXT,
    "reason" TEXT,

    CONSTRAINT "device_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "device_events_device_id_id_idx" ON "device_events"("device_id", "id");

-- CreateIndex
CREATE INDEX "device_events_organization_id_id_idx" ON "device_events"("organization_id", "id");

-- AddForeignKey
ALTER TABLE "device_events" ADD CONSTRAINT "device_events_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_events" ADD CONSTRAINT "device_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Stamp when the connection state last changed, whoever wrote it.
CREATE FUNCTION "device_connection_changed_at"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.connection_changed_at := (now() AT TIME ZONE 'utc');
  ELSIF NEW.connection_state IS DISTINCT FROM OLD.connection_state THEN
    NEW.connection_changed_at := (now() AT TIME ZONE 'utc');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "device_connection_changed_at"
  BEFORE INSERT OR UPDATE OF connection_state ON "Device"
  FOR EACH ROW EXECUTE FUNCTION "device_connection_changed_at"();

-- History (DEV-010): one row per change of either state, so no writer can forget to record it.
-- The cause is a JSON object the writer put in the transaction-local `xenon.device_cause`
-- setting (SET LOCAL / set_config(..., true)); without one the row still records the change.
CREATE FUNCTION "device_state_history"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c jsonb := NULLIF(current_setting('xenon.device_cause', true), '')::jsonb;
  old_lifecycle text;
  old_connection text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    old_lifecycle := OLD.lifecycle_state;
    old_connection := OLD.connection_state;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.lifecycle_state IS DISTINCT FROM old_lifecycle THEN
    INSERT INTO "device_events" (organization_id, device_id, kind, from_state, to_state, event,
                                 cause, actor_type, actor_id, ref, reason)
    VALUES (NEW.organization_id, NEW.id, 'lifecycle', old_lifecycle, NEW.lifecycle_state,
            c->>'event', c->>'cause', c->>'actorType', c->>'actorId', c->>'ref', c->>'reason');
  END IF;
  IF TG_OP = 'INSERT' OR NEW.connection_state IS DISTINCT FROM old_connection THEN
    INSERT INTO "device_events" (organization_id, device_id, kind, from_state, to_state, event,
                                 cause, actor_type, actor_id, ref, reason)
    VALUES (NEW.organization_id, NEW.id, 'connection', old_connection, NEW.connection_state,
            c->>'connectionEvent', c->>'cause', c->>'actorType', c->>'actorId', c->>'ref',
            c->>'reason');
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "device_state_history"
  AFTER INSERT OR UPDATE OF lifecycle_state, connection_state ON "Device"
  FOR EACH ROW EXECUTE FUNCTION "device_state_history"();
