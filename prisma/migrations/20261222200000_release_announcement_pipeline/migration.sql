CREATE TYPE "ReleaseNoteStatus" AS ENUM ('DRAFT', 'DEFERRED', 'PUBLISHED');
CREATE TYPE "ReleaseNoteDeliveryStatus" AS ENUM ('PENDING', 'CLAIMED', 'SENT', 'UNKNOWN');
CREATE TYPE "ReleaseNoteCrosspostStatus" AS ENUM ('NOT_STARTED', 'PENDING', 'CLAIMED', 'SENT', 'UNKNOWN');

CREATE TABLE "ReleaseNoteDraft" (
    "id" TEXT NOT NULL,
    "activationId" TEXT NOT NULL,
    "productionSha" VARCHAR(40) NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "verificationEvidence" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "ReleaseNoteStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "ownerDiscordUserId" TEXT NOT NULL,
    "deferredUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReleaseNoteDraft_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReleaseNoteDraft_activationId_key" ON "ReleaseNoteDraft"("activationId");
CREATE INDEX "ReleaseNoteDraft_status_updatedAt_idx" ON "ReleaseNoteDraft"("status", "updatedAt");

CREATE TABLE "PublicReleaseNote" (
    "id" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "activationId" TEXT NOT NULL,
    "productionSha" VARCHAR(40) NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PublicReleaseNote_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PublicReleaseNote_draftId_key" ON "PublicReleaseNote"("draftId");
CREATE UNIQUE INDEX "PublicReleaseNote_activationId_key" ON "PublicReleaseNote"("activationId");
CREATE INDEX "PublicReleaseNote_publishedAt_idx" ON "PublicReleaseNote"("publishedAt");
ALTER TABLE "PublicReleaseNote" ADD CONSTRAINT "PublicReleaseNote_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "ReleaseNoteDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION reject_public_release_note_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'published release notes are immutable';
END;
$$;
CREATE TRIGGER "PublicReleaseNote_immutable"
BEFORE UPDATE OR DELETE ON "PublicReleaseNote"
FOR EACH ROW EXECUTE FUNCTION reject_public_release_note_mutation();

CREATE TABLE "ReleaseNoteDiscordDelivery" (
    "id" TEXT NOT NULL,
    "publicReleaseNoteId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "status" "ReleaseNoteDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "claimToken" TEXT,
    "messageId" TEXT,
    "crosspostedAt" TIMESTAMP(3),
    "crosspostStatus" "ReleaseNoteCrosspostStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "lastFailureCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReleaseNoteDiscordDelivery_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReleaseNoteDiscordDelivery_publicReleaseNoteId_key" ON "ReleaseNoteDiscordDelivery"("publicReleaseNoteId");
CREATE UNIQUE INDEX "ReleaseNoteDiscordDelivery_messageId_key" ON "ReleaseNoteDiscordDelivery"("messageId");
CREATE UNIQUE INDEX "ReleaseNoteDiscordDelivery_publicReleaseNoteId_channelId_key" ON "ReleaseNoteDiscordDelivery"("publicReleaseNoteId", "channelId");
CREATE INDEX "ReleaseNoteDiscordDelivery_status_updatedAt_idx" ON "ReleaseNoteDiscordDelivery"("status", "updatedAt");
ALTER TABLE "ReleaseNoteDiscordDelivery" ADD CONSTRAINT "ReleaseNoteDiscordDelivery_publicReleaseNoteId_fkey" FOREIGN KEY ("publicReleaseNoteId") REFERENCES "PublicReleaseNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TYPE "ReleaseNoteOwnerNotificationStatus" AS ENUM ('PENDING', 'CLAIMED', 'SENT', 'UNKNOWN');
ALTER TABLE "ReleaseNoteDraft"
    ADD COLUMN "weeklyScheduleKey" TEXT,
    ADD COLUMN "ownerNotificationStatus" "ReleaseNoteOwnerNotificationStatus" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN "ownerNotificationToken" TEXT,
    ADD COLUMN "ownerNotifiedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "ReleaseNoteDraft_weeklyScheduleKey_key" ON "ReleaseNoteDraft"("weeklyScheduleKey");

CREATE TABLE "ReleaseNoteActivationSummary" (
    "id" TEXT NOT NULL,
    "activationId" TEXT NOT NULL,
    "productionSha" VARCHAR(40) NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "verificationEvidence" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "ownerDiscordUserId" TEXT NOT NULL,
    "weeklyDraftId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReleaseNoteActivationSummary_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReleaseNoteActivationSummary_activationId_key" ON "ReleaseNoteActivationSummary"("activationId");
CREATE INDEX "ReleaseNoteActivationSummary_weeklyDraftId_verifiedAt_idx" ON "ReleaseNoteActivationSummary"("weeklyDraftId", "verifiedAt");
ALTER TABLE "ReleaseNoteActivationSummary" ADD CONSTRAINT "ReleaseNoteActivationSummary_weeklyDraftId_fkey"
    FOREIGN KEY ("weeklyDraftId") REFERENCES "ReleaseNoteDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
