-- The command timeline of Appium sessions (XEN-123, docs/adr/0026).
CREATE TABLE "session_commands" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "method" TEXT,
    "path" TEXT,
    "name" TEXT NOT NULL,
    "detail" TEXT,
    "status" INTEGER,
    "error" TEXT,
    "message" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "appium_session_id" TEXT,
    "tunnel_id" TEXT,
    "tunnel_request_id" INTEGER,
    "client_request_id" TEXT,
    "screenshot_artifact_id" TEXT,

    CONSTRAINT "session_commands_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "session_commands_session_id_seq_key" ON "session_commands"("session_id", "seq");

CREATE INDEX "session_commands_organization_id_session_id_seq_idx" ON "session_commands"("organization_id", "session_id", "seq");
