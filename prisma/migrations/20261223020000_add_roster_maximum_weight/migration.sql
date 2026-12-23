ALTER TABLE "Roster" ADD COLUMN "maximumWeight" INTEGER;

ALTER TABLE "Roster"
ADD CONSTRAINT "Roster_weight_bounds_check"
CHECK ("minimumWeight" IS NULL OR "maximumWeight" IS NULL OR "minimumWeight" <= "maximumWeight");
