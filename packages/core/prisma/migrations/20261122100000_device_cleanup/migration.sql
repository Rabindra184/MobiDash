-- Device cleanup after every lease (ADR-0013).

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "cleanup_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "cleanup_id" TEXT,
ADD COLUMN     "cleanup_not_before" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "nodes" ADD COLUMN     "supported_commands" TEXT[] DEFAULT ARRAY[]::TEXT[];
