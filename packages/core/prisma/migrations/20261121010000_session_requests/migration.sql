-- Standalone device farm, phase 1: persisted session queue for the v1 path.

-- CreateTable
CREATE TABLE "session_requests" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'QUEUED',
    "capabilities" JSONB NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "lease_ttl_ms" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failure_reason" TEXT,
    "lease_id" TEXT,
    "organization_id" TEXT,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadline_at" TIMESTAMP(3) NOT NULL,
    "claimed_at" TIMESTAMP(3),
    "settled_at" TIMESTAMP(3),

    CONSTRAINT "session_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "session_requests_state_priority_queued_at_idx" ON "session_requests"("state", "priority", "queued_at");
