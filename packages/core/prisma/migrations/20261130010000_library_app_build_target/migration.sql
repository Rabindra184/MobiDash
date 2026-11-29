-- Which kind of iOS device a library app installs on (XEN-188, ADR-0039): `device` for an
-- APK or a device-signed IPA, `simulator` for a zipped .app built for the iOS simulator. Rows
-- from before are all device builds: the Hub refused simulator builds until now.
ALTER TABLE "library_apps" ADD COLUMN "build_target" TEXT NOT NULL DEFAULT 'device';

-- Prisma cannot express a CHECK constraint, so it lives only here; `prisma migrate diff`
-- ignores it, so the drift check stays clean.
ALTER TABLE "library_apps" ADD CONSTRAINT "library_apps_build_target_check"
    CHECK ("build_target" IN ('device', 'simulator'));
