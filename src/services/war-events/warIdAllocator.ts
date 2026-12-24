import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { normalizeTag } from "./core";

/**
 * War IDs come from one source: the `ClanWarHistory_warId_seq` sequence. A live war reserves its ID
 * in `WarIdReservation` and keeps it when it is archived. Existing IDs are never rewritten.
 */

type WarIdDb = Prisma.TransactionClient | typeof prisma;

export type WarIdentity = { clanTag: string; warStartTime: Date };

/** Largest number of sequence values one allocation may skip to get above the occupied IDs. */
const MAX_SEQUENCE_CATCH_UP = 100_000;

/** Purpose: every column that stores a war ID; the sequence must issue above all of them. */
const HIGHEST_OCCUPIED_WAR_ID = Prisma.sql`
  SELECT GREATEST(
    (SELECT MAX("warId")::bigint FROM "ClanWarHistory"),
    (SELECT MAX("warId")::bigint FROM "WarIdReservation"),
    (SELECT MAX("warId")::bigint FROM "CurrentWar"),
    (SELECT MAX("warId")::bigint FROM "WarAttacks"),
    (SELECT MAX("warId")::bigint FROM "WarEvent"),
    (SELECT MAX("warId")::bigint FROM "WarMailLifecycle"),
    (SELECT MAX("warId")::bigint FROM "WarPlanComplianceEvaluation"),
    (SELECT MAX("warId")::bigint FROM "FwaPoliceHandledViolation"),
    (SELECT MAX("sourceWarId")::bigint FROM "FwaTrackedClanWarRosterCurrent"),
    (SELECT MAX("warOwnerWarId")::bigint FROM "TodoPlayerSnapshot"),
    (SELECT MAX("warId"::bigint) FROM "WarLookup" WHERE "warId" ~ '^[0-9]{1,9}$'),
    (SELECT MAX("warId"::bigint) FROM "ClanWarParticipation" WHERE "warId" ~ '^[0-9]{1,9}$'),
    (SELECT MAX("warId"::bigint) FROM "ClanPointsSync" WHERE "warId" ~ '^[0-9]{1,9}$'),
    (SELECT MAX("warId"::bigint) FROM "ClanPostedMessage" WHERE "warId" ~ '^[0-9]{1,9}$'),
    (SELECT MAX("warId"::bigint) FROM "RepWorkActivityEvent" WHERE "warId" ~ '^[0-9]{1,9}$'),
    (SELECT MAX("warId"::bigint) FROM "BlacklistMatchSample" WHERE "warId" ~ '^[0-9]{1,9}$'),
    0
  )
`;

/**
 * Purpose: take a new war ID above every occupied one.
 * Only `nextval` moves the sequence, so concurrent callers can never be handed the same value and
 * the counter can never move backwards. A counter left behind (older image, restore, mirror copy)
 * is caught up here.
 */
export async function nextWarId(db: WarIdDb = prisma): Promise<number> {
  const rows = await db.$queryRaw<Array<{ warId: bigint | number; floor: bigint | number }>>(
    Prisma.sql`
      WITH occupied AS MATERIALIZED (SELECT (${HIGHEST_OCCUPIED_WAR_ID}) AS floor)
      SELECT MAX(nextval('"ClanWarHistory_warId_seq"'::regclass)) AS "warId", MAX(occupied.floor) AS floor
      FROM occupied
      CROSS JOIN LATERAL generate_series(
        1,
        LEAST(
          GREATEST(
            occupied.floor + 1 - (SELECT last_value + CASE WHEN is_called THEN 0 ELSE -1 END
              FROM "ClanWarHistory_warId_seq"),
            1
          ),
          ${MAX_SEQUENCE_CATCH_UP}
        )
      )
    `,
  );
  const warId = Number(rows[0]?.warId ?? NaN);
  if (!Number.isSafeInteger(warId) || warId <= Number(rows[0]?.floor ?? 0)) {
    throw new Error("war_id_sequence_behind_occupied_ids");
  }
  return warId;
}

/** Purpose: true when another war already owns this ID in the archive or holds its reservation. */
export async function isHeldByAnotherWar(
  db: WarIdDb,
  warId: number,
  war: WarIdentity,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ held: boolean }>>(
    Prisma.sql`
      SELECT (
        EXISTS (SELECT 1 FROM "ClanWarHistory"
          WHERE "warId" = ${warId} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "WarIdReservation"
          WHERE "warId" = ${warId} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "WarLookup"
          WHERE "warId" = ${String(warId)} AND NOT ("clanTag" = ${war.clanTag} AND "startTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "ClanWarParticipation"
          WHERE "warId" = ${String(warId)} AND NOT ("clanTag" = ${war.clanTag} AND "warStartTime" = ${war.warStartTime}))
        OR EXISTS (SELECT 1 FROM "CurrentWar" WHERE "warId" = ${warId} AND "clanTag" <> ${war.clanTag})
        OR EXISTS (SELECT 1 FROM "WarAttacks" WHERE "warId" = ${warId} AND "clanTag" <> ${war.clanTag})
      ) AS held
    `,
  );
  return rows[0]?.held === true;
}

async function findReservedWarId(db: WarIdDb, war: WarIdentity): Promise<number | null> {
  const row = await db.warIdReservation.findUnique({
    where: { clanTag_warStartTime: war },
    select: { warId: true },
  });
  return row?.warId ?? null;
}

/** Purpose: the ID this logical war already carries, from before it had a reservation. */
async function findRecordedWarId(db: WarIdDb, war: WarIdentity): Promise<number | null> {
  const current = await db.currentWar.findFirst({
    where: { clanTag: war.clanTag, startTime: war.warStartTime, warId: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { warId: true },
  });
  if (current?.warId) return current.warId;
  const attack = await db.warAttacks.findFirst({
    where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
    select: { warId: true },
  });
  return attack?.warId || null;
}

/**
 * Purpose: return the one ID of a live war, reserving it on first use.
 * The primary key makes every concurrent caller read the same winning row. It must not run inside a
 * caller's transaction, where a concurrent reservation could stay invisible.
 */
export async function reserveWarId(input: WarIdentity): Promise<number> {
  const war = {
    clanTag: normalizeTag(input.clanTag),
    warStartTime: input.warStartTime,
  };
  const reserved = await findReservedWarId(prisma, war);
  if (reserved !== null) return reserved;

  let candidate = await findRecordedWarId(prisma, war);
  if (candidate !== null && (await isHeldByAnotherWar(prisma, candidate, war))) {
    console.warn(
      `[war-id] event=recorded_id_shared clan=${war.clanTag} war_start=${war.warStartTime.toISOString()} war_id=${candidate}`,
    );
    candidate = null;
  }
  // A second attempt only follows a recorded ID that another war reserved in the meantime.
  for (const proposed of [candidate, null]) {
    await prisma.warIdReservation.createMany({
      data: [{ ...war, warId: proposed ?? (await nextWarId()) }],
      skipDuplicates: true,
    });
    const winner = await findReservedWarId(prisma, war);
    if (winner !== null) return winner;
  }
  throw new Error("war_id_reservation_failed");
}

/**
 * Purpose: choose the ID a war is archived under. The archived row keeps its ID; otherwise the live
 * ID carries over unless another war already owns it.
 */
export async function resolveArchiveWarId(
  tx: Prisma.TransactionClient,
  input: WarIdentity & { opponentTag: string; liveWarId: number | null },
): Promise<number> {
  const war = { clanTag: input.clanTag, warStartTime: input.warStartTime };
  // Two processes archiving one war would insert the same explicit ID and collide on the primary
  // key, so the second waits and then reads the first one's row.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`war-archive:${war.clanTag}:${war.warStartTime.toISOString()}`}, 0))`;
  const archived = await tx.clanWarHistory.findUnique({
    where: {
      warStartTime_clanTag_opponentTag: { ...war, opponentTag: input.opponentTag },
    },
    select: { warId: true },
  });
  if (archived) return archived.warId;

  // The reservation is tried too: another war may hold the live ID while this war's own is free.
  const reserved = await findReservedWarId(tx, war);
  for (const candidate of new Set([input.liveWarId, reserved])) {
    if (candidate === null) continue;
    if (!(await isHeldByAnotherWar(tx, candidate, war))) return candidate;
    console.warn(
      `[war-id] event=live_id_not_preserved clan=${war.clanTag} war_start=${war.warStartTime.toISOString()} live_war_id=${candidate}`,
    );
  }
  return nextWarId(tx);
}
