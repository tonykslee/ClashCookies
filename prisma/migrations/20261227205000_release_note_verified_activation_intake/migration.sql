CREATE TABLE "ReleaseNoteVerifiedActivation" (
    "id" TEXT NOT NULL,
    "activationId" TEXT NOT NULL,
    "workflowRunId" TEXT NOT NULL,
    "workflowRunAttempt" INTEGER NOT NULL,
    "workflowPath" TEXT NOT NULL,
    "productionSha" VARCHAR(40) NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "verificationEvidence" TEXT NOT NULL,
    "curatedHighlights" TEXT,
    "ownerDiscordUserId" TEXT NOT NULL,
    "weeklyDraftId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReleaseNoteVerifiedActivation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReleaseNoteVerifiedActivation_activationId_key" ON "ReleaseNoteVerifiedActivation"("activationId");
CREATE UNIQUE INDEX "ReleaseNoteVerifiedActivation_run_attempt_key" ON "ReleaseNoteVerifiedActivation"("workflowRunId", "workflowRunAttempt");
CREATE INDEX "ReleaseNoteVerifiedActivation_weeklyDraftId_verifiedAt_idx" ON "ReleaseNoteVerifiedActivation"("weeklyDraftId", "verifiedAt");
CREATE INDEX "ReleaseNoteVerifiedActivation_ownerDiscordUserId_verifiedAt_idx" ON "ReleaseNoteVerifiedActivation"("ownerDiscordUserId", "verifiedAt");
ALTER TABLE "ReleaseNoteVerifiedActivation" ADD CONSTRAINT "ReleaseNoteVerifiedActivation_weeklyDraftId_fkey"
    FOREIGN KEY ("weeklyDraftId") REFERENCES "ReleaseNoteDraft"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "ReleaseNoteVerifiedActivationCursor" (
    "source" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReleaseNoteVerifiedActivationCursor_pkey" PRIMARY KEY ("source")
);
