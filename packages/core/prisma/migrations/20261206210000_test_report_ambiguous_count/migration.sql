-- How many tests a report left out as ambiguous; `ambiguous` names at most 50 of them.
ALTER TABLE "test_reports" ADD COLUMN "ambiguous_count" INTEGER NOT NULL DEFAULT 0;
