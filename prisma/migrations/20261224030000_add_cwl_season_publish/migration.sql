-- AlterTable
ALTER TABLE "CwlSeasonDraft" ADD COLUMN "publishChannelId" TEXT,
ADD COLUMN "keepOpenRosterIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Roster" ADD COLUMN "seasonPublishKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Roster_seasonPublishKey_key" ON "Roster"("seasonPublishKey");
