-- CreateTable
CREATE TABLE "session_performance" (
    "session_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "device_id" TEXT,
    "platform" TEXT,
    "app_id" TEXT,
    "thresholds" JSONB,
    "verdict" TEXT NOT NULL DEFAULT 'none',
    "checks" JSONB,
    "samples" INTEGER NOT NULL DEFAULT 0,
    "device_cpu_n" INTEGER NOT NULL DEFAULT 0,
    "device_cpu_sum" DOUBLE PRECISION,
    "device_cpu_peak" DOUBLE PRECISION,
    "device_cpu_p95" DOUBLE PRECISION,
    "device_mem_n" INTEGER NOT NULL DEFAULT 0,
    "device_mem_sum" DOUBLE PRECISION,
    "device_mem_peak" DOUBLE PRECISION,
    "device_mem_p95" DOUBLE PRECISION,
    "app_cpu_n" INTEGER NOT NULL DEFAULT 0,
    "app_cpu_sum" DOUBLE PRECISION,
    "app_cpu_peak" DOUBLE PRECISION,
    "app_cpu_p95" DOUBLE PRECISION,
    "app_mem_n" INTEGER NOT NULL DEFAULT 0,
    "app_mem_sum" DOUBLE PRECISION,
    "app_mem_peak" DOUBLE PRECISION,
    "app_mem_p95" DOUBLE PRECISION,
    "summarized_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_performance_pkey" PRIMARY KEY ("session_id")
);

-- CreateIndex
CREATE INDEX "session_performance_organization_id_verdict_idx" ON "session_performance"("organization_id", "verdict");

-- CreateIndex
CREATE INDEX "session_performance_verdict_created_at_idx" ON "session_performance"("verdict", "created_at");

-- AddForeignKey
ALTER TABLE "session_performance" ADD CONSTRAINT "session_performance_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
