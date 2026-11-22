-- The v1 app library (XEN-111): uploaded APKs and IPAs, bytes stored as artifacts.

-- CreateTable
CREATE TABLE "library_apps" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "package_id" TEXT NOT NULL,
    "version" TEXT,
    "build_number" TEXT,
    "name" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_apps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "library_apps_artifact_id_key" ON "library_apps"("artifact_id");

-- CreateIndex
CREATE INDEX "library_apps_organization_id_created_at_idx" ON "library_apps"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "library_apps_organization_id_package_id_idx" ON "library_apps"("organization_id", "package_id");

-- CreateIndex
CREATE UNIQUE INDEX "library_apps_organization_id_sha256_key" ON "library_apps"("organization_id", "sha256");

-- AddForeignKey
ALTER TABLE "library_apps" ADD CONSTRAINT "library_apps_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_apps" ADD CONSTRAINT "library_apps_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "artifacts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
