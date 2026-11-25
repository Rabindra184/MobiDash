-- Health monitoring (XEN-105, docs/adr/0022): the newest sample of each device and Node host.
ALTER TABLE "Device" ADD COLUMN "health" JSONB,
                     ADD COLUMN "health_reported_at" TIMESTAMP(3);

ALTER TABLE "nodes" ADD COLUMN "host_health" JSONB,
                    ADD COLUMN "health_reported_at" TIMESTAMP(3);
