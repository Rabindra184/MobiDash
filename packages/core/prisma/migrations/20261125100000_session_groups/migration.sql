-- Atomic multi-device allocation (XEN-130, docs/adr/0022-atomic-multi-device-allocation.md).
-- A group request is one session_requests row per member sharing group_id; the leases of a group
-- grant share device_leases.group_id and start, renew and end together.

-- AlterTable
ALTER TABLE "device_leases" ADD COLUMN     "group_id" TEXT;

-- AlterTable
ALTER TABLE "session_requests" ADD COLUMN     "group_id" TEXT,
ADD COLUMN     "group_index" INTEGER,
ADD COLUMN     "group_role" TEXT,
ADD COLUMN     "held_device_id" TEXT;

-- CreateIndex
CREATE INDEX "device_leases_group_id_idx" ON "device_leases"("group_id");

-- CreateIndex
CREATE INDEX "session_requests_held_device_id_idx" ON "session_requests"("held_device_id");

-- CreateIndex
CREATE UNIQUE INDEX "session_requests_group_id_group_index_key" ON "session_requests"("group_id", "group_index");

-- CreateIndex
CREATE UNIQUE INDEX "session_requests_group_id_group_role_key" ON "session_requests"("group_id", "group_role");
