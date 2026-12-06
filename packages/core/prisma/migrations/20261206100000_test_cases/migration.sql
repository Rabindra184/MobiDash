-- Where a build came from, and the test cases that ran in it.
ALTER TABLE "Build"
  ADD COLUMN "commit_sha" TEXT,
  ADD COLUMN "branch" TEXT,
  ADD COLUMN "pull_request" INTEGER,
  ADD COLUMN "repository" TEXT,
  ADD COLUMN "run_url" TEXT,
  ADD COLUMN "ci_provider" TEXT;

CREATE TABLE "test_cases" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "build_id" TEXT,
    "suite" TEXT,
    "test_id" TEXT NOT NULL,
    "variant" TEXT NOT NULL DEFAULT '',
    "attempt" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "duration_ms" INTEGER,
    "failure_message" TEXT,
    "report_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_cases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "test_case_sessions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "test_case_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "role" TEXT,
    "from_at" TIMESTAMP(3),
    "to_at" TIMESTAMP(3),
    "status" TEXT,

    CONSTRAINT "test_case_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "test_reports" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "build_id" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "variant" TEXT NOT NULL,
    "tests" INTEGER NOT NULL,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_reports_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "test_cases_organization_id_build_id_test_id_variant_attempt_key" ON "test_cases"("organization_id", "build_id", "test_id", "variant", "attempt");
CREATE INDEX "test_cases_organization_id_build_id_status_idx" ON "test_cases"("organization_id", "build_id", "status");
CREATE INDEX "test_case_sessions_organization_id_session_id_idx" ON "test_case_sessions"("organization_id", "session_id");
CREATE INDEX "test_case_sessions_test_case_id_idx" ON "test_case_sessions"("test_case_id");
CREATE UNIQUE INDEX "test_reports_organization_id_build_id_sha256_key" ON "test_reports"("organization_id", "build_id", "sha256");

ALTER TABLE "test_cases" ADD CONSTRAINT "test_cases_build_id_fkey" FOREIGN KEY ("build_id") REFERENCES "Build"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "test_case_sessions" ADD CONSTRAINT "test_case_sessions_test_case_id_fkey" FOREIGN KEY ("test_case_id") REFERENCES "test_cases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
