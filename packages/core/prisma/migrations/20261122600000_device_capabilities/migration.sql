-- What the owning Node will attempt on each device (XEN-102, ADR-0019): a JSON array of names,
-- NULL while the Node is too old to say. Not the legacy "capability" column.

-- AlterTable
ALTER TABLE "Device" ADD COLUMN "reported_capabilities" TEXT;
