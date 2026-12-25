-- AlterTable
ALTER TABLE "CwlSeasonDraft" ADD COLUMN "indexLeaseToken" TEXT,
ADD COLUMN "indexLeaseExpiresAt" TIMESTAMP(3),
ADD COLUMN "indexStale" BOOLEAN NOT NULL DEFAULT false;
