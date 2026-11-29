-- OAuth 2.1 sign-in for agents on /xenon/mcp (docs/adr/0045, XEN-185).
-- oauth_clients is global, like users: a client registers before any organisation consents to it.
-- oauth_authorizations.organization_id stays null until a signed-in person opens the consent page.

-- AlterTable
ALTER TABLE "sdk_leases" ADD COLUMN     "grant_id" TEXT;

-- CreateTable
CREATE TABLE "oauth_clients" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "redirect_uris" TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_authorizations" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "redirect_uri" TEXT NOT NULL,
    "code_challenge" TEXT NOT NULL,
    "scopes" TEXT[],
    "state" TEXT,
    "resource" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "organization_id" TEXT,
    "user_id" TEXT,
    "decision" TEXT,
    "decided_at" TIMESTAMP(3),
    "granted_scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMP(3),
    "used_at" TIMESTAMP(3),
    "grant_id" TEXT,

    CONSTRAINT "oauth_authorizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_grants" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "scopes" TEXT[],
    "refresh_hash" TEXT NOT NULL,
    "rotated_from" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "revoke_reason" TEXT,

    CONSTRAINT "oauth_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oauth_access_tokens" (
    "token_hash" TEXT NOT NULL,
    "grant_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "scopes" TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "oauth_access_tokens_pkey" PRIMARY KEY ("token_hash")
);

-- CreateIndex
CREATE INDEX "oauth_clients_last_used_at_idx" ON "oauth_clients"("last_used_at");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_authorizations_code_hash_key" ON "oauth_authorizations"("code_hash");

-- CreateIndex
CREATE INDEX "oauth_authorizations_expires_at_idx" ON "oauth_authorizations"("expires_at");

-- CreateIndex
CREATE INDEX "oauth_authorizations_organization_id_idx" ON "oauth_authorizations"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_grants_refresh_hash_key" ON "oauth_grants"("refresh_hash");

-- CreateIndex
CREATE INDEX "oauth_grants_organization_id_user_id_idx" ON "oauth_grants"("organization_id", "user_id");

-- CreateIndex
CREATE INDEX "oauth_grants_rotated_from_idx" ON "oauth_grants"("rotated_from");

-- CreateIndex
CREATE INDEX "oauth_access_tokens_grant_id_idx" ON "oauth_access_tokens"("grant_id");

-- CreateIndex
CREATE INDEX "oauth_access_tokens_expires_at_idx" ON "oauth_access_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "sdk_leases_grant_id_idx" ON "sdk_leases"("grant_id");

-- AddForeignKey
ALTER TABLE "oauth_authorizations" ADD CONSTRAINT "oauth_authorizations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AlterTable
ALTER TABLE "oauth_authorizations" ADD COLUMN     "address_key" TEXT,
ADD COLUMN     "redirect_uri_given" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "oauth_clients" ADD COLUMN     "registered_from" TEXT;

-- CreateIndex
CREATE INDEX "oauth_authorizations_client_id_idx" ON "oauth_authorizations"("client_id");

-- CreateIndex
CREATE INDEX "oauth_authorizations_address_key_idx" ON "oauth_authorizations"("address_key");

-- CreateIndex
CREATE INDEX "oauth_clients_registered_from_created_at_idx" ON "oauth_clients"("registered_from", "created_at");

