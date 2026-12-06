-- A report keeps the test ids it left out as ambiguous, so the same upload again answers them.
ALTER TABLE "test_reports" ADD COLUMN "ambiguous" TEXT[] DEFAULT ARRAY[]::TEXT[];
