-- AlterTable
ALTER TABLE "org_security_settings" ADD COLUMN     "ip_allowlist" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "ip_allowlist_enabled" BOOLEAN NOT NULL DEFAULT false;
