-- Device pools and groups, model, manufacturer and metadata (XEN-103, docs/adr/0020).
-- Membership is by udid within the organisation, not by the Device row, so a device that comes
-- back under another host is still pooled.

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "manufacturer" TEXT,
ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "model" TEXT;

-- CreateTable
CREATE TABLE "device_pools" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_pools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_pool_devices" (
    "organization_id" TEXT NOT NULL,
    "udid" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_pool_devices_pkey" PRIMARY KEY ("organization_id","udid")
);

-- CreateTable
CREATE TABLE "device_pool_members" (
    "pool_id" TEXT NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_pool_members_pkey" PRIMARY KEY ("pool_id","actor_type","actor_id")
);

-- CreateTable
CREATE TABLE "device_groups" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "device_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_group_devices" (
    "group_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "udid" TEXT NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_group_devices_pkey" PRIMARY KEY ("group_id","udid")
);

-- CreateIndex
CREATE UNIQUE INDEX "device_pools_organization_id_name_key" ON "device_pools"("organization_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "device_pools_id_organization_id_key" ON "device_pools"("id", "organization_id");

-- CreateIndex
CREATE INDEX "device_pool_devices_pool_id_idx" ON "device_pool_devices"("pool_id");

-- CreateIndex
CREATE INDEX "device_pool_members_actor_type_actor_id_idx" ON "device_pool_members"("actor_type", "actor_id");

-- CreateIndex
CREATE UNIQUE INDEX "device_groups_organization_id_name_key" ON "device_groups"("organization_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "device_groups_id_organization_id_key" ON "device_groups"("id", "organization_id");

-- CreateIndex
CREATE INDEX "device_group_devices_organization_id_udid_idx" ON "device_group_devices"("organization_id", "udid");

-- AddForeignKey
ALTER TABLE "device_pools" ADD CONSTRAINT "device_pools_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_pool_devices" ADD CONSTRAINT "device_pool_devices_pool_id_organization_id_fkey" FOREIGN KEY ("pool_id", "organization_id") REFERENCES "device_pools"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_pool_members" ADD CONSTRAINT "device_pool_members_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "device_pools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_groups" ADD CONSTRAINT "device_groups_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_group_devices" ADD CONSTRAINT "device_group_devices_group_id_organization_id_fkey" FOREIGN KEY ("group_id", "organization_id") REFERENCES "device_groups"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

