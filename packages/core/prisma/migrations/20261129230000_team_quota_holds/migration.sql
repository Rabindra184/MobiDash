-- A group waiting on its team's device limit keeps that capacity for itself (ADR-0046): each of
-- its members names the team it would be charged to, and requests behind it count them.
ALTER TABLE "session_requests" ADD COLUMN "held_team_id" TEXT;
