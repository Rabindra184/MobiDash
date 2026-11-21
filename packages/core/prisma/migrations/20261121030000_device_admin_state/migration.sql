-- Maintenance and quarantine on the device state machine.

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "grant_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reported_ready" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "state_reason" TEXT;
