-- CreateTable
CREATE TABLE "session_metric_batches" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "first_at" TIMESTAMP(3) NOT NULL,
    "last_at" TIMESTAMP(3) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "final" BOOLEAN NOT NULL DEFAULT false,
    "samples" JSONB NOT NULL,

    CONSTRAINT "session_metric_batches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "session_metric_batches_organization_id_session_id_first_at_idx" ON "session_metric_batches"("organization_id", "session_id", "first_at");

-- CreateIndex
CREATE INDEX "session_metric_batches_received_at_idx" ON "session_metric_batches"("received_at");

-- AddForeignKey
ALTER TABLE "session_metric_batches" ADD CONSTRAINT "session_metric_batches_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
