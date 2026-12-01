-- AlterTable
ALTER TABLE "sso_configs" ADD COLUMN     "authorization_endpoint" TEXT,
ADD COLUMN     "display_name" TEXT,
ADD COLUMN     "jwks_uri" TEXT,
ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'entra',
ADD COLUMN     "roles_claim" TEXT NOT NULL DEFAULT 'roles',
ADD COLUMN     "token_endpoint" TEXT;

