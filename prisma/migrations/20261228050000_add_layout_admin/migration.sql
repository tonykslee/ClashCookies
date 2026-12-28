-- Additive: nullable layout columns for /layout-admin and a table for uploaded base pictures.
-- AlterTable
ALTER TABLE "LayoutRecord" ADD COLUMN     "brokenAt" TIMESTAMP(3),
ADD COLUMN     "brokenByDiscordUserId" TEXT,
ADD COLUMN     "ownerGuildId" TEXT;

-- CreateTable
CREATE TABLE "LayoutImage" (
    "layoutId" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "filename" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LayoutImage_pkey" PRIMARY KEY ("layoutId")
);

-- AddForeignKey
ALTER TABLE "LayoutImage" ADD CONSTRAINT "LayoutImage_layoutId_fkey" FOREIGN KEY ("layoutId") REFERENCES "LayoutRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
