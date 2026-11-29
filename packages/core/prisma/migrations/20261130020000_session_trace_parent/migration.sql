-- Spans on lease-only sessions (ADR-0040, XEN-188). A request's trace context is stored with it so
-- its spans are written by whichever Hub process settles or ends it, after a wait or a restart.
ALTER TABLE "session_requests" ADD COLUMN "traced" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "session_requests" ADD COLUMN "trace_parent" TEXT;
ALTER TABLE "Session" ADD COLUMN "trace_parent" TEXT;
