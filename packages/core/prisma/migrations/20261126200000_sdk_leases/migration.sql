-- SDK leases (XEN-185, docs/adr/0030-sdk-leases-and-mcp.md): devices held for a pipeline or an
-- AI agent, stored as RESERVATION rows of device_leases; a waiting one keeps its place in
-- session_requests as kind sdk_lease.

-- AlterTable
ALTER TABLE "session_requests" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'session';

-- CreateTable
CREATE TABLE "sdk_leases" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "members" JSONB NOT NULL,
    "heartbeat_seconds" INTEGER NOT NULL,
    "heartbeat_free" BOOLEAN NOT NULL DEFAULT false,
    "duration_ms" INTEGER NOT NULL,
    "reason" TEXT,
    "build_id" TEXT,
    "state" TEXT NOT NULL DEFAULT 'WAITING',
    "end_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeat_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "wait_until" TIMESTAMP(3),
    "granted_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "sdk_leases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sdk_leases_organization_id_idx" ON "sdk_leases"("organization_id");

-- CreateIndex
CREATE INDEX "sdk_leases_state_idx" ON "sdk_leases"("state");

-- AddForeignKey
ALTER TABLE "sdk_leases" ADD CONSTRAINT "sdk_leases_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

