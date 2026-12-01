-- Retention policies and the artifact lifecycle (docs/adr/0051).

-- CreateTable
CREATE TABLE "retention_settings" (
    "organization_id" TEXT NOT NULL,
    "screenshot_days" INTEGER,
    "video_days" INTEGER,
    "device_log_days" INTEGER,
    "network_capture_days" INTEGER,
    "other_days" INTEGER,
    "audit_days" INTEGER,
    "legal_hold" BOOLEAN NOT NULL DEFAULT false,
    "legal_hold_reason" TEXT,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retention_settings_pkey" PRIMARY KEY ("organization_id"),
    CONSTRAINT "retention_settings_days_check" CHECK (
        ("screenshot_days" IS NULL OR "screenshot_days" BETWEEN 0 AND 3650) AND
        ("video_days" IS NULL OR "video_days" BETWEEN 0 AND 3650) AND
        ("device_log_days" IS NULL OR "device_log_days" BETWEEN 0 AND 3650) AND
        ("network_capture_days" IS NULL OR "network_capture_days" BETWEEN 0 AND 3650) AND
        ("other_days" IS NULL OR "other_days" BETWEEN 0 AND 3650) AND
        ("audit_days" IS NULL OR "audit_days" BETWEEN 0 AND 36500)
    ),
    CONSTRAINT "retention_settings_reason_check" CHECK (
        "legal_hold_reason" IS NULL OR char_length("legal_hold_reason") <= 500
    )
);

-- AddForeignKey
ALTER TABLE "retention_settings" ADD CONSTRAINT "retention_settings_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The sweep's look: only rows that can expire.
CREATE INDEX "artifacts_expires_at_idx" ON "artifacts"("expires_at") WHERE "expires_at" IS NOT NULL;
