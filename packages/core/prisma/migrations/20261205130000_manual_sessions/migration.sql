-- Manual control sessions (the dashboard's take control) leave session history only when the
-- tester keeps them (docs/superpowers/specs/2026-12-05-manual-session-retention-design.md).
ALTER TABLE "Session" ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'test',
ADD COLUMN "kept_at" TIMESTAMP(3),
ADD COLUMN "kept_by_type" TEXT,
ADD COLUMN "kept_by_id" TEXT,
ADD COLUMN "kept_reason" TEXT;

ALTER TABLE "session_requests" ADD COLUMN "manual" BOOLEAN NOT NULL DEFAULT false;

-- The purge sweep reads only unkept manual rows, by when they ended. Prisma cannot express a
-- partial index, so it lives here only, like device_leases_team_id_active_idx.
CREATE INDEX "session_unkept_manual_idx" ON "Session"("organization_id", "endTime")
    WHERE origin = 'manual' AND kept_at IS NULL;

-- Take-control sessions from before this change: named `Manual control`, a single lease-only
-- request, and no commands (a /wd/hub run always has some). They become manual but kept, so they
-- leave the totals and are never purged. `webdriver = false` only rules out a /wd/hub request
-- stored since 20261205120000_session_request_webdriver; every older row has the column's default
-- false, so for those the NOT EXISTS session_commands test is the real discriminator. A test
-- reruns this between the markers.
-- backfill:start
UPDATE "Session" s SET origin = 'manual', kept_at = coalesce(s."endTime", now() AT TIME ZONE 'utc'), kept_reason = 'backfill' FROM session_requests r WHERE r.id = s.id AND s.name = 'Manual control' AND r.kind = 'session' AND r.group_id IS NULL AND r.webdriver = false AND NOT EXISTS (SELECT 1 FROM session_commands c WHERE c.session_id = s.id);
-- backfill:end
