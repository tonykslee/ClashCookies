CREATE TABLE "GuildShopItem" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price" INTEGER NOT NULL,
    "roleId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GuildShopItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "GuildShopItem_guildId_active_idx" ON "GuildShopItem"("guildId", "active");

CREATE TABLE "GuildShopPurchase" (
    "id" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "price" INTEGER NOT NULL,
    "roleId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,

    CONSTRAINT "GuildShopPurchase_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GuildShopPurchase_reservationId_key" ON "GuildShopPurchase"("reservationId");

CREATE INDEX "GuildShopPurchase_guildId_state_idx" ON "GuildShopPurchase"("guildId", "state");
