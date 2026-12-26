-- Deliberate per-guild member enrollment; do not backfill existing wallets or ledger entries.
CREATE TABLE "DuskGuildEnrollment" (
    "guildId" TEXT NOT NULL,
    "identityId" UUID NOT NULL,
    "enrolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DuskGuildEnrollment_pkey" PRIMARY KEY ("guildId", "identityId")
);

CREATE INDEX "DuskGuildEnrollment_identityId_enrolledAt_idx"
    ON "DuskGuildEnrollment"("identityId", "enrolledAt");

ALTER TABLE "DuskGuildEnrollment"
    ADD CONSTRAINT "DuskGuildEnrollment_identityId_fkey"
    FOREIGN KEY ("identityId") REFERENCES "DuskIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Existing accepted swaps retain their verified ownership contract; new acceptances snapshot the guild policy.
ALTER TABLE "TransferSwap"
    ADD COLUMN "requireVerifiedOwnership" BOOLEAN NOT NULL DEFAULT TRUE;
