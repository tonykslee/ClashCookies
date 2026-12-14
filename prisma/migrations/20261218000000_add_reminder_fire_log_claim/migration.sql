-- A reminder is CLAIMED until Discord confirms delivery; an expired claim is resent.
ALTER TYPE "ReminderDispatchStatus" ADD VALUE IF NOT EXISTS 'CLAIMED';
ALTER TABLE "ReminderFireLog" ADD COLUMN "claimToken" TEXT, ADD COLUMN "claimedAt" TIMESTAMP(3);
