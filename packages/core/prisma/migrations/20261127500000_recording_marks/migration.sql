-- AlterTable
ALTER TABLE "artifacts" ADD COLUMN     "media_started_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "recording_marks" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "end_at" TIMESTAMP(3),
    "shape" TEXT NOT NULL,
    "geometry" JSONB NOT NULL,
    "color" TEXT NOT NULL,
    "text" TEXT,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recording_marks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recording_bookmarks" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "label" TEXT NOT NULL,
    "note" TEXT,
    "source" TEXT NOT NULL,
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recording_bookmarks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "recording_marks_organization_id_session_id_at_idx" ON "recording_marks"("organization_id", "session_id", "at");

-- CreateIndex
CREATE INDEX "recording_bookmarks_organization_id_session_id_at_idx" ON "recording_bookmarks"("organization_id", "session_id", "at");

-- AddForeignKey
ALTER TABLE "recording_marks" ADD CONSTRAINT "recording_marks_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_bookmarks" ADD CONSTRAINT "recording_bookmarks_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

