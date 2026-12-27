-- Additive: member-scoped Market eligibility exceptions as an append-only event log. No existing table changes.
CREATE TABLE "DuskEligibilityExceptionEvent" (
    "id" SERIAL NOT NULL,
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "ruleId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actorIdentityId" UUID NOT NULL,
    "requestId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DuskEligibilityExceptionEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DuskEligibilityExceptionEvent_requestId_key" ON "DuskEligibilityExceptionEvent"("requestId");

CREATE INDEX "DuskEligibilityExceptionEvent_guildId_identityId_id_idx" ON "DuskEligibilityExceptionEvent"("guildId", "identityId", "id");
