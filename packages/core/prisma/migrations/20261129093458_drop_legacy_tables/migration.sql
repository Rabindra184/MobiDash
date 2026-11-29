/*
  Warnings:

  - You are about to drop the column `busy` on the `Device` table. All the data in the column will be lost.
  - You are about to drop the column `offline` on the `Device` table. All the data in the column will be lost.
  - You are about to drop the column `userBlocked` on the `Device` table. All the data in the column will be lost.
  - You are about to drop the column `is_profiling_available` on the `Session` table. All the data in the column will be lost.
  - You are about to drop the column `video_recording` on the `Session` table. All the data in the column will be lost.
  - You are about to drop the `App` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `CLIArgs` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `LocatorEtalon` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Log` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `PendingSession` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Profiling` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `SessionLog` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `WebConfig` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `WebhookConfig` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `WebhookDelivery` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "App" DROP CONSTRAINT "App_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "Log" DROP CONSTRAINT "Log_session_id_fkey";

-- DropForeignKey
ALTER TABLE "Profiling" DROP CONSTRAINT "Profiling_session_id_fkey";

-- DropForeignKey
ALTER TABLE "SessionLog" DROP CONSTRAINT "SessionLog_session_id_fkey";

-- DropForeignKey
ALTER TABLE "WebhookConfig" DROP CONSTRAINT "WebhookConfig_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "WebhookDelivery" DROP CONSTRAINT "WebhookDelivery_webhook_id_fkey";

-- AlterTable
ALTER TABLE "Device" DROP COLUMN "busy",
DROP COLUMN "offline",
DROP COLUMN "userBlocked";

-- AlterTable
ALTER TABLE "Session" DROP COLUMN "is_profiling_available",
DROP COLUMN "video_recording";

-- DropTable
DROP TABLE "App";

-- DropTable
DROP TABLE "CLIArgs";

-- DropTable
DROP TABLE "LocatorEtalon";

-- DropTable
DROP TABLE "Log";

-- DropTable
DROP TABLE "PendingSession";

-- DropTable
DROP TABLE "Profiling";

-- DropTable
DROP TABLE "SessionLog";

-- DropTable
DROP TABLE "WebConfig";

-- DropTable
DROP TABLE "WebhookConfig";

-- DropTable
DROP TABLE "WebhookDelivery";
