-- Additive: developer API applications, approval, credentials and usage (#2852). No existing table changes.
-- CreateTable
CREATE TABLE "ApiApplication" (
    "id" TEXT NOT NULL,
    "ownerDiscordId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT,
    "purpose" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "perMinute" INTEGER NOT NULL DEFAULT 60,
    "perDay" INTEGER NOT NULL DEFAULT 5000,
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiApplication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiAccessRequest" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "openKey" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "scopes" TEXT NOT NULL,
    "guildIds" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ApiAccessRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiScopeGrant" (
    "applicationId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "ApiScopeGrant_pkey" PRIMARY KEY ("applicationId","scope")
);

-- CreateTable
CREATE TABLE "ApiGuildGrant" (
    "applicationId" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "grantedBy" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "ApiGuildGrant_pkey" PRIMARY KEY ("applicationId","guildId","scope")
);

-- CreateTable
CREATE TABLE "ApiCredential" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "publicId" TEXT,
    "secretHash" TEXT,
    "googleClientId" TEXT,
    "googleSubject" TEXT,
    "identityKey" TEXT,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "lastRequestId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiAuditEvent" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiUsageRollup" (
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "granularity" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "count" INTEGER NOT NULL,
    "totalDurationMs" BIGINT NOT NULL,
    "maxDurationMs" INTEGER NOT NULL,

    CONSTRAINT "ApiUsageRollup_pkey" PRIMARY KEY ("applicationId","bucketStart","granularity","operation","scope","guildId","status")
);

-- CreateIndex
CREATE INDEX "ApiApplication_ownerDiscordId_status_idx" ON "ApiApplication"("ownerDiscordId", "status");

-- CreateIndex
CREATE INDEX "ApiApplication_status_updatedAt_idx" ON "ApiApplication"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ApiAccessRequest_openKey_key" ON "ApiAccessRequest"("openKey");

-- CreateIndex
CREATE INDEX "ApiAccessRequest_applicationId_createdAt_idx" ON "ApiAccessRequest"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiGuildGrant_guildId_idx" ON "ApiGuildGrant"("guildId");

-- CreateIndex
CREATE UNIQUE INDEX "ApiCredential_publicId_key" ON "ApiCredential"("publicId");

-- CreateIndex
CREATE UNIQUE INDEX "ApiCredential_identityKey_key" ON "ApiCredential"("identityKey");

-- CreateIndex
CREATE INDEX "ApiCredential_applicationId_createdAt_idx" ON "ApiCredential"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiAuditEvent_applicationId_createdAt_idx" ON "ApiAuditEvent"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiAuditEvent_actorId_action_createdAt_idx" ON "ApiAuditEvent"("actorId", "action", "createdAt");

-- CreateIndex
CREATE INDEX "ApiUsageRollup_granularity_bucketStart_idx" ON "ApiUsageRollup"("granularity", "bucketStart");
