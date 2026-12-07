-- xenon:actionEffect: what a checked command did to the screen. Nullable, no backfill.
ALTER TABLE "session_commands"
  ADD COLUMN "effect" TEXT,
  ADD COLUMN "effect_reason" TEXT,
  ADD COLUMN "typed_check" TEXT,
  ADD COLUMN "effect_ms" INTEGER;
