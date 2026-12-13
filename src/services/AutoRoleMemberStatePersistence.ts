import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

/** Maximum rows of routine (skipped/no-op) member state held before one write. */
export const AUTOROLE_MEMBER_STATE_BATCH_SIZE = 200;

export type AutoRoleMemberStateWrite = {
  guildId: string;
  discordUserId: string;
  lastEvaluatedAt: Date;
  /** Null when this evaluation applied nothing; the stored value is then kept. */
  lastAppliedAt: Date | null;
  lastResultHash: string | null;
  lastError: string | null;
};

// The columns are UTC TIMESTAMP(3); convert explicitly so the session time zone cannot shift values.
const utcTimestamp = (value: Date | null): Prisma.Sql =>
  Prisma.sql`(${value?.toISOString() ?? null}::text::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Purpose: upsert member state rows in one statement without letting an older refresh replace newer
 * state. Rows must have distinct (guildId, discordUserId) keys.
 */
export async function writeAutoRoleMemberStates(rows: AutoRoleMemberStateWrite[]): Promise<void> {
  if (rows.length === 0) {
    return;
  }

  const writtenAt = utcTimestamp(new Date());
  // A fixed row order keeps overlapping refreshes from deadlocking on each other's row locks.
  const ordered = [...rows].sort((left, right) => left.discordUserId.localeCompare(right.discordUserId));
  const values = ordered.map(
    (row) => Prisma.sql`(
      ${randomUUID()}, ${row.guildId}, ${row.discordUserId},
      ${utcTimestamp(row.lastEvaluatedAt)}, ${utcTimestamp(row.lastAppliedAt)},
      ${row.lastResultHash}, ${row.lastError}, ${writtenAt}
    )`,
  );

  // GREATEST ignores NULL, so a missing lastAppliedAt keeps the stored one.
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "AutoRoleMemberState" AS state (
      "id", "guildId", "discordUserId", "lastEvaluatedAt", "lastAppliedAt",
      "lastResultHash", "lastError", "updatedAt"
    )
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("guildId", "discordUserId") DO UPDATE SET
      "lastEvaluatedAt" = GREATEST(state."lastEvaluatedAt", EXCLUDED."lastEvaluatedAt"),
      "lastAppliedAt" = GREATEST(state."lastAppliedAt", EXCLUDED."lastAppliedAt"),
      "lastResultHash" = CASE
        WHEN state."lastEvaluatedAt" > EXCLUDED."lastEvaluatedAt" THEN state."lastResultHash"
        ELSE EXCLUDED."lastResultHash"
      END,
      "lastError" = CASE
        WHEN state."lastEvaluatedAt" > EXCLUDED."lastEvaluatedAt" THEN state."lastError"
        ELSE EXCLUDED."lastError"
      END,
      "updatedAt" = GREATEST(state."updatedAt", EXCLUDED."updatedAt")
  `);
}
