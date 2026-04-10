-- CreateTable
CREATE TABLE "Node" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 4724,
    "status" TEXT NOT NULL DEFAULT 'ONLINE',
    "lastHeartbeat" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connectedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "udid" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'FREE',
    "lastUsedAt" DATETIME,
    CONSTRAINT "Device_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "nodeId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "capabilities" TEXT NOT NULL,
    "appiumUrl" TEXT,
    "failReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "endedAt" DATETIME,
    CONSTRAINT "Session_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Session_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PendingSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "capabilities" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "timeoutAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "CommandLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "args" TEXT,
    "response" TEXT,
    "duration" INTEGER NOT NULL,
    "healed" BOOLEAN NOT NULL DEFAULT false,
    "healTier" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "Node_host_key" ON "Node"("host");

-- CreateIndex
CREATE INDEX "Device_platform_status_idx" ON "Device"("platform", "status");

-- CreateIndex
CREATE INDEX "Device_nodeId_status_idx" ON "Device"("nodeId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Device_udid_nodeId_key" ON "Device"("udid", "nodeId");

-- CreateIndex
CREATE INDEX "Session_status_createdAt_idx" ON "Session"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Session_nodeId_status_idx" ON "Session"("nodeId", "status");

-- CreateIndex
CREATE INDEX "PendingSession_createdAt_priority_idx" ON "PendingSession"("createdAt", "priority");

-- CreateIndex
CREATE INDEX "CommandLog_sessionId_createdAt_idx" ON "CommandLog"("sessionId", "createdAt");
