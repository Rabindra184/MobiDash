-- App crashes and ANRs of Appium sessions (XEN-137, docs/adr/0058).
CREATE TABLE "session_crashes" (
    "id" BIGSERIAL NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "process" TEXT NOT NULL,
    "pid" INTEGER,
    "app" BOOLEAN,
    "at" TIMESTAMP(3) NOT NULL,
    "summary" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "artifact" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_crashes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "session_crashes_session_id_at_idx" ON "session_crashes"("session_id", "at");
