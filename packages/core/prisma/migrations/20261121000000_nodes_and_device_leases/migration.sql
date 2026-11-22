-- Standalone device farm, phase 1: Node registry and Postgres-owned device leases
-- (docs/adr/0004-postgres-leases-with-fencing.md).

-- AlterTable: existing rows get an id before the column becomes required.
ALTER TABLE "Device" ADD COLUMN     "id" TEXT,
ADD COLUMN     "last_leased_at" TIMESTAMP(3),
ADD COLUMN     "lifecycle_state" TEXT NOT NULL DEFAULT 'DISCOVERED',
ADD COLUMN     "organization_id" TEXT;

UPDATE "Device" SET "id" = gen_random_uuid()::text WHERE "id" IS NULL;

ALTER TABLE "Device" ALTER COLUMN "id" SET NOT NULL;

-- CreateTable
CREATE TABLE "nodes" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "host" TEXT,
    "port" INTEGER,
    "host_platform" TEXT,
    "agent_version" TEXT,
    "protocol_version" INTEGER,
    "credential_hash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OFFLINE',
    "last_heartbeat_at" TIMESTAMP(3),
    "organization_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_leases" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'OWNERSHIP',
    "state" TEXT NOT NULL DEFAULT 'ACTIVE',
    -- Fencing token: one sequence for all leases, so a newer lease always has a larger token.
    "fencing_token" BIGSERIAL NOT NULL,
    "owner_type" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "organization_id" TEXT,
    "acquired_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "renewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "released_at" TIMESTAMP(3),
    "release_reason" TEXT,

    CONSTRAINT "device_leases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "nodes_name_key" ON "nodes"("name");

-- CreateIndex
CREATE UNIQUE INDEX "device_leases_fencing_token_key" ON "device_leases"("fencing_token");

-- CreateIndex
CREATE INDEX "device_leases_state_expires_at_idx" ON "device_leases"("state", "expires_at");

-- CreateIndex
CREATE INDEX "device_leases_device_id_state_idx" ON "device_leases"("device_id", "state");

-- CreateIndex
CREATE INDEX "device_leases_owner_type_owner_id_idx" ON "device_leases"("owner_type", "owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "Device_id_key" ON "Device"("id");

-- CreateIndex
CREATE INDEX "Device_lifecycle_state_platform_idx" ON "Device"("lifecycle_state", "platform");

-- AddForeignKey
ALTER TABLE "device_leases" ADD CONSTRAINT "device_leases_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- At most one ACTIVE lease per device and kind. Prisma cannot express a partial index, so it
-- lives only here; `prisma migrate diff` ignores it, so the drift check stays clean.
CREATE UNIQUE INDEX "device_leases_one_active_per_device_kind"
    ON "device_leases"("device_id", "kind") WHERE "state" = 'ACTIVE';
