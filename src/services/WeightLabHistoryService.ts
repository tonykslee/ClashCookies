import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { getPlayerLinksForDiscordUserWithTrust, normalizePlayerTag } from "./PlayerLinkService";
import { readWeightCheck, resolveStoredWeight, totalWarWeight, type WeightCheck, type WeightLabMeasurementMode } from "./weightLabCheck";

/**
 * Private Weight Lab history. PlayerLink stays the only owner of who holds a tag: every read and write needs the
 * member to hold the tag now, and only ever touches rows that same member saved.
 */

const MAX_ENTRIES_PER_ACCOUNT = 500;
const MAX_ROWS_PER_SECTION = 2_000;
const MAX_WEIGHT = 10_000_000;
const TOWN_HALL_ID = 1_000_001;
const SECTIONS = ["buildings", "traps", "units", "siege_machines", "heroes", "spells", "pets", "equipment"] as const;

type VillageRow = { data: number; lvl?: number; cnt?: number; timer?: number; extra?: true };
export type WeightLabVillage = { timestamp: number } & Partial<Record<(typeof SECTIONS)[number], VillageRow[]>>;

export type WeightLabEntry = {
  id: string;
  playerTag: string;
  savedAt: string;
  exportedAt: string;
  measuredWeight: number;
  measurementMode: WeightLabMeasurementMode | null;
  goalWeight: number | null;
  townHall: number;
  calculatorVersion: string;
};

export type WeightLabSaveResult =
  | { outcome: "saved" | "duplicate"; entry: WeightLabEntry; check: WeightCheck | null }
  | { outcome: "invalid_request" | "invalid_export" | "wrong_account" | "not_linked" | "history_full" };

const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Purpose: accept the game's epoch seconds, epoch milliseconds or ISO text, and keep whole seconds. */
function exportSeconds(value: unknown, now: number): number | null {
  const millis = typeof value === "number" ? (value > 4_102_444_800 ? value : value * 1000)
    : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis) || millis < 946_684_800_000 || millis > now + 24 * 60 * 60_000) return null;
  return Math.floor(millis / 1000);
}

/** Purpose: rebuild the export from an allowlist, so nothing else from the pasted JSON can be stored. */
function normalizeVillage(input: Record<string, unknown>, now: number): { village: WeightLabVillage; townHall: number } | null {
  const timestamp = exportSeconds(input.timestamp, now);
  if (timestamp === null) return null;
  const village: WeightLabVillage = { timestamp };
  for (const section of SECTIONS) {
    const list = input[section];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_ROWS_PER_SECTION) return null;
    const rows: VillageRow[] = [];
    for (const row of list) {
      if (!isObject(row)) return null;
      if (row.village && row.village !== "home" && row.village !== "homeVillage") continue;
      if (!integer(row.data, 1, 2_000_000_000)) return null;
      const kept: VillageRow = { data: row.data };
      for (const [field, max] of [["lvl", 1_000], ["cnt", 1_000], ["timer", 1_000_000_000]] as const) {
        const value = row[field];
        if (value === undefined) continue;
        if (!integer(value, 0, max)) return null;
        kept[field] = value;
      }
      if (row.extra === true || row.extra === 1 || row.extra === "1") kept.extra = true;
      rows.push(kept);
    }
    village[section] = rows;
  }
  const townHalls = (village.buildings ?? []).filter((row) => row.data === TOWN_HALL_ID);
  const townHall = townHalls[0]?.lvl;
  return townHalls.length === 1 && integer(townHall, 1, 30) ? { village, townHall } : null;
}

const entrySelect = {
  id: true, playerTag: true, createdAt: true, exportCapturedAt: true, measuredWeight: true, measurementMode: true,
  goalWeight: true, townHall: true, calculatorVersion: true,
} satisfies Prisma.WeightLabAnalysisSelect;

function toEntry({ createdAt, exportCapturedAt, ...row }: Prisma.WeightLabAnalysisGetPayload<{ select: typeof entrySelect }>): WeightLabEntry {
  return { ...row, measurementMode: row.measurementMode as WeightLabMeasurementMode | null, measuredWeight: totalWarWeight(row.measuredWeight, row.townHall, row.measurementMode as WeightLabMeasurementMode | null), savedAt: createdAt.toISOString(), exportedAt: exportCapturedAt.toISOString() };
}

/** Purpose: confirm the member holds the tag, and keep that true until the surrounding transaction ends. */
async function holdsTag(tx: Prisma.TransactionClient, discordUserId: string, playerTag: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ discordUserId: string | null }>>`
    SELECT "discordUserId" FROM "PlayerLink" WHERE "playerTag" = ${playerTag} FOR SHARE`;
  return rows[0]?.discordUserId === discordUserId;
}

/** Purpose: the member's linked accounts, with what is already known about each. */
export async function listWeightLabAccounts(discordUserId: string) {
  const links = await getPlayerLinksForDiscordUserWithTrust({ discordUserId });
  const playerTags = links.map((link) => link.playerTag);
  const [current, saved, newest] = await Promise.all([
    prisma.playerCurrent.findMany({ where: { playerTag: { in: playerTags } }, select: { playerTag: true, playerName: true, townHall: true } }),
    prisma.weightLabAnalysis.groupBy({ by: ["playerTag"], where: { discordUserId, playerTag: { in: playerTags } }, _max: { createdAt: true } }),
    // The same "newest export" the weight check reads, one row per account.
    prisma.weightLabAnalysis.findMany({
      where: { discordUserId, playerTag: { in: playerTags } },
      distinct: ["playerTag"],
      orderBy: [{ playerTag: "asc" }, { exportCapturedAt: "desc" }, { createdAt: "desc" }],
      select: { playerTag: true, measuredWeight: true, measurementMode: true, townHall: true },
    }),
  ]);
  return links.map(({ playerTag, playerName }) => {
    const known = current.find((row) => row.playerTag === playerTag);
    const weight = newest.find((row) => row.playerTag === playerTag);
    return {
      playerTag,
      playerName: playerName ?? known?.playerName ?? null,
      townHall: known?.townHall ?? null,
      lastSavedAt: saved.find((row) => row.playerTag === playerTag)?._max.createdAt?.toISOString() ?? null,
      warWeight: weight ? totalWarWeight(weight.measuredWeight, weight.townHall, weight.measurementMode as WeightLabMeasurementMode | null) : null,
    };
  });
}

/** Purpose: the member's own history for one held tag, oldest first, with the check of its newest export; null when they do not hold it. */
export async function listWeightLabHistory(
  discordUserId: string, tag: string, now = Date.now(),
): Promise<{ entries: WeightLabEntry[]; check: WeightCheck | null } | null> {
  const playerTag = normalizePlayerTag(tag);
  if (!playerTag) return null;
  return prisma.$transaction(async (tx) => {
    if (!(await holdsTag(tx, discordUserId, playerTag))) return null;
    const rows = await tx.weightLabAnalysis.findMany({
      where: { discordUserId, playerTag },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: entrySelect,
    });
    return { entries: rows.map(toEntry), check: await readWeightCheck(discordUserId, playerTag, now, tx) };
  });
}

/** Purpose: reopen one saved analysis; a missing entry and someone else's entry look the same. */
export async function openWeightLabAnalysis(discordUserId: string, id: string) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.weightLabAnalysis.findFirst({ where: { id, discordUserId }, select: { ...entrySelect, village: true } });
    if (!row || !(await holdsTag(tx, discordUserId, row.playerTag))) return null;
    const { village, ...entry } = row;
    return { ...toEntry(entry), village: village as unknown as WeightLabVillage };
  });
}

/**
 * Purpose: keep one analysis per export of a held tag. Submitting the same export again corrects its weight and
 * goal, so a mistyped number never becomes a second point in the history.
 */
export async function saveWeightLabAnalysis(discordUserId: string, input: Record<string, unknown>, now = Date.now()): Promise<WeightLabSaveResult> {
  const playerTag = typeof input.playerTag === "string" ? normalizePlayerTag(input.playerTag) : "";
  const { measuredWeight, measurementMode, goalWeight = null, calculatorVersion } = input;
  if (!playerTag || !integer(measuredWeight, 1, MAX_WEIGHT) || !(goalWeight === null || integer(goalWeight, 1, MAX_WEIGHT))
    || !["auto", "total", "storage"].includes(String(measurementMode))
    || typeof calculatorVersion !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(calculatorVersion)) {
    return { outcome: "invalid_request" };
  }
  const source = isObject(input.export) ? input.export : null;
  const exportTag = source && typeof source.tag === "string" ? normalizePlayerTag(source.tag) : "";
  if (!source || !exportTag) return { outcome: "invalid_export" };
  if (exportTag !== playerTag) return { outcome: "wrong_account" };
  const normalized = normalizeVillage(source, now);
  if (!normalized) return { outcome: "invalid_export" };
  const mode = measurementMode as WeightLabMeasurementMode;
  if (resolveStoredWeight(measuredWeight, normalized.townHall, mode).total > MAX_WEIGHT) return { outcome: "invalid_request" };

  const contentHash = createHash("sha256").update(JSON.stringify(normalized.village)).digest("hex");
  const key = { discordUserId_playerTag_contentHash: { discordUserId, playerTag, contentHash } };
  return prisma.$transaction(async (tx): Promise<WeightLabSaveResult> => {
    if (!(await holdsTag(tx, discordUserId, playerTag))) return { outcome: "not_linked" };
    const existing = await tx.weightLabAnalysis.findUnique({ where: key, select: { id: true } });
    if (!existing && (await tx.weightLabAnalysis.count({ where: { discordUserId, playerTag } })) >= MAX_ENTRIES_PER_ACCOUNT) {
      return { outcome: "history_full" };
    }
    const { count } = await tx.weightLabAnalysis.createMany({
      data: [{
        discordUserId, playerTag, contentHash, measuredWeight, measurementMode: mode, goalWeight, calculatorVersion,
        townHall: normalized.townHall,
        exportCapturedAt: new Date(normalized.village.timestamp * 1000),
        village: normalized.village as unknown as Prisma.InputJsonValue,
      }],
      skipDuplicates: true,
    });
    const row = await tx.weightLabAnalysis.update({ where: key, data: count ? {} : { measuredWeight, measurementMode: mode, goalWeight, calculatorVersion }, select: entrySelect });
    return { outcome: count ? "saved" : "duplicate", entry: toEntry(row), check: await readWeightCheck(discordUserId, playerTag, now, tx) };
  });
}

/** Purpose: verified weights among the member's own held tags, for their own `/accounts` view. */
export async function listVerifiedWeights(discordUserId: string, playerTags: string[]): Promise<Map<string, number>> {
  const saved = await prisma.weightLabAnalysis.findMany({
    where: { discordUserId, playerTag: { in: playerTags } }, distinct: ["playerTag"], select: { playerTag: true },
  });
  const checks = await Promise.all(saved.map(async ({ playerTag }) => [playerTag, await readWeightCheck(discordUserId, playerTag)] as const));
  return new Map(checks.flatMap(([tag, check]) => (check?.status === "verified" ? [[tag, check.measuredWeight] as const] : [])));
}
