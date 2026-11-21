-- Reservations are leases of kind RESERVATION; the note carries the reason.

-- AlterTable
ALTER TABLE "device_leases" ADD COLUMN     "note" TEXT;
