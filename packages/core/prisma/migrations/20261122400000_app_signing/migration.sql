-- Signing and provisioning of library apps (XEN-112).

-- AlterTable
ALTER TABLE "library_apps" ADD COLUMN "signing" JSONB;
