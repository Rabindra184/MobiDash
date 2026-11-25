-- Private-network tunnels for Appium sessions (ADR-0025).

-- CreateTable
CREATE TABLE "network_tunnels" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hosts" TEXT[],
    "created_by_type" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "closed_at" TIMESTAMP(3),
    "closed_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "network_tunnels_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "network_tunnels_organization_id_idx" ON "network_tunnels"("organization_id");

-- AddForeignKey
ALTER TABLE "network_tunnels" ADD CONSTRAINT "network_tunnels_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
