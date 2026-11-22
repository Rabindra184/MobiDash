-- Node mutual TLS and single-use, per-organisation enrollment tokens (ADR-0016).

-- AlterTable
ALTER TABLE "nodes" ADD COLUMN     "certificate_pinned_at" TIMESTAMP(3),
ADD COLUMN     "certificate_sha256" TEXT;

-- CreateTable
CREATE TABLE "node_enrollment_tokens" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "used_by_node_id" TEXT,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "node_enrollment_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "node_enrollment_tokens_token_hash_key" ON "node_enrollment_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "node_enrollment_tokens_organization_id_idx" ON "node_enrollment_tokens"("organization_id");

-- AddForeignKey
ALTER TABLE "node_enrollment_tokens" ADD CONSTRAINT "node_enrollment_tokens_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
