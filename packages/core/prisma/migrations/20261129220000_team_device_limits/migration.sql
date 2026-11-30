-- Team device limits (ADR-0046, SCH-012): a team may cap how many distinct devices it holds at
-- once, and every lease records the team it is charged to.
ALTER TABLE "teams" ADD COLUMN "max_devices" INTEGER;
ALTER TABLE "teams" ADD CONSTRAINT "teams_max_devices_nonnegative"
    CHECK ("max_devices" IS NULL OR "max_devices" >= 0);

ALTER TABLE "device_leases" ADD COLUMN "team_id" TEXT;

-- What a grant counts: the live leases charged to one team. Prisma cannot express a partial
-- index, so it lives here only, like device_leases_one_active_per_device_kind.
CREATE INDEX "device_leases_team_id_active_idx"
    ON "device_leases"("team_id") WHERE "state" = 'ACTIVE';
