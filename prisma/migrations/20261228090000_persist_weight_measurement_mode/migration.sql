-- Keep newly saved Weight Lab input semantics so an intentional total is never inferred as one storage.
-- NULL is reserved for unchanged legacy rows, which remain eligible for read-time inference.
ALTER TABLE "WeightLabAnalysis"
  ADD COLUMN "measurementMode" VARCHAR(16);
