-- CreateTable
CREATE TABLE "locator_fingerprints" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL DEFAULT '',
    "platform" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "selector" TEXT NOT NULL,
    "node_name" TEXT NOT NULL,
    "attributes" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "locator_fingerprints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "healing_events" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "command_id" TEXT,
    "app_id" TEXT NOT NULL DEFAULT '',
    "platform" TEXT NOT NULL,
    "device_udid" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "selector" TEXT NOT NULL,
    "healed_strategy" TEXT NOT NULL,
    "healed_selector" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "tier" TEXT NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "healing_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "selector_states" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL DEFAULT '',
    "strategy" TEXT NOT NULL,
    "selector" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "fixed_at" TIMESTAMP(3),
    "fixed_by_type" TEXT,
    "fixed_by_id" TEXT,
    "resolved_at" TIMESTAMP(3),
    "muted_at" TIMESTAMP(3),
    "muted_by_type" TEXT,
    "muted_by_id" TEXT,
    "mute_reason" TEXT,
    "regression_count" INTEGER NOT NULL DEFAULT 0,
    "last_event_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "selector_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "selector_events" (
    "id" TEXT NOT NULL,
    "state_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actor_type" TEXT,
    "actor_id" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "selector_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "selector_finds" (
    "state_id" TEXT NOT NULL,
    "build_id" TEXT NOT NULL,
    "found_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "selector_finds_pkey" PRIMARY KEY ("state_id","build_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "locator_fingerprints_organization_id_app_id_platform_strate_key" ON "locator_fingerprints"("organization_id", "app_id", "platform", "strategy", "selector");

-- CreateIndex
CREATE INDEX "healing_events_organization_id_created_at_idx" ON "healing_events"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "healing_events_organization_id_session_id_idx" ON "healing_events"("organization_id", "session_id");

-- CreateIndex
CREATE INDEX "healing_events_organization_id_strategy_selector_created_at_idx" ON "healing_events"("organization_id", "strategy", "selector", "created_at");

-- CreateIndex
CREATE INDEX "selector_states_organization_id_status_idx" ON "selector_states"("organization_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "selector_states_organization_id_app_id_strategy_selector_key" ON "selector_states"("organization_id", "app_id", "strategy", "selector");

-- CreateIndex
CREATE INDEX "selector_events_state_id_created_at_idx" ON "selector_events"("state_id", "created_at");

-- AddForeignKey
ALTER TABLE "locator_fingerprints" ADD CONSTRAINT "locator_fingerprints_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "healing_events" ADD CONSTRAINT "healing_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "selector_states" ADD CONSTRAINT "selector_states_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "selector_events" ADD CONSTRAINT "selector_events_state_id_fkey" FOREIGN KEY ("state_id") REFERENCES "selector_states"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "selector_finds" ADD CONSTRAINT "selector_finds_state_id_fkey" FOREIGN KEY ("state_id") REFERENCES "selector_states"("id") ON DELETE CASCADE ON UPDATE CASCADE;

