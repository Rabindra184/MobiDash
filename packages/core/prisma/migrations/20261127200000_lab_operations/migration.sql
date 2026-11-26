-- CreateTable
CREATE TABLE "lab_alert_settings" (
    "organization_id" TEXT NOT NULL,
    "node_offline_minutes" INTEGER NOT NULL DEFAULT 5,
    "device_offline_minutes" INTEGER NOT NULL DEFAULT 30,
    "queue_wait_minutes" INTEGER NOT NULL DEFAULT 15,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lab_alert_settings_pkey" PRIMARY KEY ("organization_id")
);

-- CreateTable
CREATE TABLE "lab_alerts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject_type" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "subject_name" TEXT,
    "state" TEXT NOT NULL,
    "detail" TEXT,
    "opened_at" TIMESTAMP(3) NOT NULL,
    "resolved_at" TIMESTAMP(3),
    "occurrences" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "lab_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lab_alerts_organization_id_state_idx" ON "lab_alerts"("organization_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "lab_alerts_organization_id_kind_subject_id_key" ON "lab_alerts"("organization_id", "kind", "subject_id");

-- AddForeignKey
ALTER TABLE "lab_alert_settings" ADD CONSTRAINT "lab_alert_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lab_alerts" ADD CONSTRAINT "lab_alerts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

