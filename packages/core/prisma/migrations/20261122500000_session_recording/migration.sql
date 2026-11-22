-- Whether a session asked to be recorded and what came of it (XEN-053, ADR-0018).

-- AlterTable
ALTER TABLE "session_requests" ADD COLUMN "recording" TEXT;
