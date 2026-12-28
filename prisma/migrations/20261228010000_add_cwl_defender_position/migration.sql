-- Additive: the CWL attack target's order within the war. Older rows stay NULL.
ALTER TABLE "CwlRoundMemberCurrent" ADD COLUMN "defenderPosition" INTEGER;
ALTER TABLE "CwlRoundMemberHistory" ADD COLUMN "defenderPosition" INTEGER;
