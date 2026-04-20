-- Initial schema for Xenon Orchestrator
-- Covers Build, Session, SessionLog, Log, Profiling, App, Device,
-- PendingSession, CLIArgs, WebhookConfig, WebhookDelivery, WebConfig, LocatorEtalon.

-- CreateTable
CREATE TABLE "Build" (
    "id"        TEXT NOT NULL,
    "name"      TEXT,
    "status"    TEXT NOT NULL DEFAULT 'RUNNING',
    "startTime" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endTime"   TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Build_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id"                      TEXT NOT NULL,
    "build_id"                TEXT,
    "name"                    TEXT,
    "status"                  TEXT NOT NULL DEFAULT 'running',
    "desired_capabilities"    TEXT NOT NULL,
    "session_capabilities"    TEXT NOT NULL,
    "node_id"                 TEXT NOT NULL,
    "has_live_video"          BOOLEAN NOT NULL,
    "video_recording_enabled" BOOLEAN NOT NULL DEFAULT true,
    "video_recording"         TEXT,
    "startTime"               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endTime"                 TIMESTAMP(3),
    "failure_reason"          TEXT,
    "is_profiling_available"  BOOLEAN NOT NULL DEFAULT false,
    "device_info"             TEXT,
    "device_udid"             TEXT NOT NULL,
    "device_platform"         TEXT NOT NULL,
    "device_version"          TEXT NOT NULL,
    "device_name"             TEXT,
    "performance_trace"       TEXT,
    "failure_category"        TEXT,
    "ai_analysis"             TEXT,
    "tags"                    TEXT,
    "trace_id"                TEXT,
    "createdAt"               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"               TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Session_build_id_idx"     ON "Session"("build_id");
CREATE INDEX "Session_status_idx"       ON "Session"("status");
CREATE INDEX "Session_device_udid_idx"  ON "Session"("device_udid");

-- CreateTable
CREATE TABLE "SessionLog" (
    "id"                 TEXT NOT NULL,
    "session_id"         TEXT NOT NULL,
    "command_name"       TEXT,
    "url"                TEXT NOT NULL,
    "method"             TEXT NOT NULL,
    "title"              TEXT NOT NULL,
    "subtitle"           TEXT,
    "body"               TEXT,
    "response"           TEXT NOT NULL,
    "screenshot"         TEXT,
    "is_success"         BOOLEAN,
    "is_error"           BOOLEAN NOT NULL DEFAULT false,
    "is_healed"          BOOLEAN NOT NULL DEFAULT false,
    "original_selector"  TEXT,
    "healed_selector"    TEXT,
    "healing_confidence" DOUBLE PRECISION,
    "duration"           INTEGER,
    "span_id"            TEXT,
    "trace_id"           TEXT,
    "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"          TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SessionLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SessionLog_session_id_createdAt_idx" ON "SessionLog"("session_id", "createdAt");

-- CreateTable
CREATE TABLE "Log" (
    "id"         TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "log_type"   TEXT NOT NULL,
    "message"    TEXT NOT NULL,
    "timestamp"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"  TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Log_session_id_timestamp_idx" ON "Log"("session_id", "timestamp");

-- CreateTable
CREATE TABLE "Profiling" (
    "id"                SERIAL NOT NULL,
    "session_id"        TEXT NOT NULL,
    "cpu"               TEXT,
    "memory"            TEXT,
    "total_cpu_used"    TEXT,
    "total_memory_used" TEXT,
    "raw_cpu_log"       TEXT,
    "raw_memory_log"    TEXT,
    "timestamp"         TIMESTAMP(3) NOT NULL,
    "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"         TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Profiling_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Profiling_session_id_timestamp_idx" ON "Profiling"("session_id", "timestamp");

-- CreateTable
CREATE TABLE "App" (
    "id"           TEXT NOT NULL,
    "name"         TEXT NOT NULL,
    "filename"     TEXT NOT NULL,
    "filepath"     TEXT NOT NULL,
    "mimetype"     TEXT NOT NULL,
    "size"         INTEGER NOT NULL,
    "package_name" TEXT,
    "version"      TEXT,
    "platform"     TEXT,
    "md5"          TEXT,
    "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"    TIMESTAMP(3) NOT NULL,
    CONSTRAINT "App_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "App_md5_key" ON "App"("md5");

-- CreateTable
CREATE TABLE "Device" (
    "udid"                      TEXT NOT NULL,
    "host"                      TEXT NOT NULL,
    "systemPort"                INTEGER,
    "proxyPort"                 INTEGER,
    "proxyHost"                 TEXT,
    "wdaLocalPort"              INTEGER,
    "name"                      TEXT DEFAULT 'unknown',
    "state"                     TEXT DEFAULT 'available',
    "sdk"                       TEXT DEFAULT 'unknown',
    "platform"                  TEXT DEFAULT 'unknown',
    "deviceType"                TEXT DEFAULT 'real',
    "busy"                      BOOLEAN DEFAULT false,
    "userBlocked"               BOOLEAN DEFAULT false,
    "realDevice"                BOOLEAN DEFAULT true,
    "session_id"                TEXT,
    "offline"                   BOOLEAN DEFAULT false,
    "mjpegServerPort"           INTEGER,
    "last_cmd_executed_at"      DOUBLE PRECISION,
    "total_utilization_time_ms" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "sessionStartTime"          DOUBLE PRECISION NOT NULL DEFAULT 0,
    "newCommandTimeout"         INTEGER,
    "cloud"                     TEXT,
    "derivedDataPath"           TEXT,
    "chromeDriverPath"          TEXT,
    "capability"                TEXT,
    "adbRemoteHost"             TEXT,
    "adbPort"                   INTEGER,
    "node_id"                   TEXT,
    "screenWidth"               TEXT,
    "screenHeight"              TEXT,
    "dashboard_link"            TEXT,
    "total_session_count"       INTEGER DEFAULT 0,
    "createdAt"                 TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"                 TIMESTAMP(3) NOT NULL,
    "healthCheckError"          TEXT,
    "healthStatus"              TEXT DEFAULT 'Healthy',
    "lastHealthCheckAt"         DOUBLE PRECISION,
    "battery_level"             INTEGER,
    "reservation_reason"        TEXT,
    "reserved_by"               TEXT,
    "reserved_until"            DOUBLE PRECISION,
    "storageFree"               TEXT,
    "tags"                      TEXT,
    "thermal_status"            TEXT,
    "sessionProgress"           TEXT DEFAULT '',
    "total_healed_count"        INTEGER DEFAULT 0,
    "ip"                        TEXT DEFAULT '',
    CONSTRAINT "Device_pkey" PRIMARY KEY ("udid", "host")
);

-- CreateTable
CREATE TABLE "PendingSession" (
    "id"            SERIAL NOT NULL,
    "capability_id" TEXT NOT NULL,
    "capability"    TEXT NOT NULL,
    "createdAt"     DOUBLE PRECISION NOT NULL,
    "timeout_at"    DOUBLE PRECISION,
    CONSTRAINT "PendingSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingSession_capability_id_key" ON "PendingSession"("capability_id");

-- CreateTable
CREATE TABLE "CLIArgs" (
    "id"        SERIAL NOT NULL,
    "args"      TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CLIArgs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookConfig" (
    "id"               TEXT NOT NULL,
    "url"              TEXT NOT NULL,
    "type"             TEXT NOT NULL DEFAULT 'slack',
    "events"           TEXT NOT NULL,
    "active"           BOOLEAN NOT NULL DEFAULT true,
    "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"        TIMESTAMP(3) NOT NULL,
    "payload_template" TEXT,
    CONSTRAINT "WebhookConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookDelivery" (
    "id"              TEXT NOT NULL,
    "webhook_id"      TEXT NOT NULL,
    "event_type"      TEXT NOT NULL,
    "payload"         TEXT NOT NULL,
    "status"          TEXT NOT NULL DEFAULT 'pending',
    "attempts"        INTEGER NOT NULL DEFAULT 0,
    "last_attempt_at" TIMESTAMP(3),
    "response_code"   INTEGER,
    "error_message"   TEXT,
    "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebhookDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WebhookDelivery_webhook_id_createdAt_idx" ON "WebhookDelivery"("webhook_id", "createdAt");
CREATE INDEX "WebhookDelivery_status_idx"              ON "WebhookDelivery"("status");

-- CreateTable
CREATE TABLE "WebConfig" (
    "id"        TEXT NOT NULL DEFAULT 'global',
    "name"      TEXT NOT NULL,
    "value"     TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WebConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WebConfig_name_key" ON "WebConfig"("name");

-- CreateTable
CREATE TABLE "LocatorEtalon" (
    "id"         TEXT NOT NULL,
    "selector"   TEXT NOT NULL,
    "strategy"   TEXT NOT NULL,
    "attributes" TEXT NOT NULL,
    "node_name"  TEXT NOT NULL,
    "path"       TEXT,
    "last_seen"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"  TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LocatorEtalon_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LocatorEtalon_selector_key" ON "LocatorEtalon"("selector");

-- AddForeignKey
ALTER TABLE "Session"         ADD CONSTRAINT "Session_build_id_fkey"          FOREIGN KEY ("build_id")   REFERENCES "Build"("id")         ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "SessionLog"      ADD CONSTRAINT "SessionLog_session_id_fkey"     FOREIGN KEY ("session_id") REFERENCES "Session"("id")       ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Log"             ADD CONSTRAINT "Log_session_id_fkey"            FOREIGN KEY ("session_id") REFERENCES "Session"("id")       ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Profiling"       ADD CONSTRAINT "Profiling_session_id_fkey"      FOREIGN KEY ("session_id") REFERENCES "Session"("id")       ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_webhook_id_fkey" FOREIGN KEY ("webhook_id") REFERENCES "WebhookConfig"("id") ON DELETE CASCADE  ON UPDATE CASCADE;
