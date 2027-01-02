ALTER TABLE "Roster"
ADD COLUMN "postedContinuationMessageIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
