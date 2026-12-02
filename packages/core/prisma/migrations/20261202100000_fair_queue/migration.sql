-- Fair scheduling across teams (ADR-0056): each request carries its place in the fair line.
-- Requests already waiting keep their arrival order.
ALTER TABLE "session_requests" ADD COLUMN "fair_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "session_requests" SET "fair_at" = "queued_at";
DROP INDEX IF EXISTS "session_requests_state_priority_queued_at_idx";
CREATE INDEX "session_requests_state_priority_fair_at_idx"
  ON "session_requests"("state", "priority", "fair_at");

-- Why a waiting request was passed by, for its own status (ADR-0056).
ALTER TABLE "session_requests" ADD COLUMN "waiting_for" TEXT;
