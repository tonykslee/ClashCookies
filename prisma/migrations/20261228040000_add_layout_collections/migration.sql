-- Additive: layout collections, their role limits and their entries. No existing table or row changes.
-- CreateEnum
CREATE TYPE "LayoutCollectionCategory" AS ENUM ('FWA', 'WAR', 'CWL', 'LEGENDS', 'OTHER');

-- CreateTable
CREATE TABLE "LayoutCollection" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "category" "LayoutCollectionCategory" NOT NULL,
    "createdByDiscordUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LayoutCollection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LayoutCollectionRole" (
    "collectionId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,

    CONSTRAINT "LayoutCollectionRole_pkey" PRIMARY KEY ("collectionId","roleId")
);

-- CreateTable
CREATE TABLE "LayoutCollectionEntry" (
    "collectionId" TEXT NOT NULL,
    "layoutId" TEXT NOT NULL,
    "variant" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LayoutCollectionEntry_pkey" PRIMARY KEY ("collectionId","layoutId")
);

-- CreateIndex
CREATE UNIQUE INDEX "LayoutCollection_guildId_nameKey_key" ON "LayoutCollection"("guildId", "nameKey");

-- CreateIndex
CREATE INDEX "LayoutCollectionEntry_layoutId_idx" ON "LayoutCollectionEntry"("layoutId");

-- AddForeignKey
ALTER TABLE "LayoutCollectionRole" ADD CONSTRAINT "LayoutCollectionRole_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "LayoutCollection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LayoutCollectionEntry" ADD CONSTRAINT "LayoutCollectionEntry_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "LayoutCollection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LayoutCollectionEntry" ADD CONSTRAINT "LayoutCollectionEntry_layoutId_fkey" FOREIGN KEY ("layoutId") REFERENCES "LayoutRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

