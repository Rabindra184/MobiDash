-- Why a Node cannot use a device it reports, as a code.
ALTER TABLE "Device" ADD COLUMN "not_ready_reason" TEXT;
