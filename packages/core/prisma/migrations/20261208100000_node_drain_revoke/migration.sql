-- Draining and revoking a Node (ADR-0063).
ALTER TABLE "nodes" ADD COLUMN "drained_at" TIMESTAMP(3),
    ADD COLUMN "drain_reason" TEXT,
    ADD COLUMN "revoked_at" TIMESTAMP(3);
