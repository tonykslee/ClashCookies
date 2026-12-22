import { Prisma } from "@prisma/client";
import { normalizeClashTagWithHash } from "../../helper/clashTag";
import { prisma } from "../../prisma";
import { parseCocTime } from "../war-events/core";
import { completeArchiveParticipantsForIdentity } from "../war-events/history";
import { ApiError } from "./apiError";
import { assertQueryParams, encodeKeysetCursor, parseKeysetCursor, parsePageLimit, toPage } from "./pagination";
import { toPublicText } from "./publicLayoutPresentation";

export const FWA_WAR_ARCHIVE_PATH = "/api/v1/fwa/wars";
export const FWA_WAR_ARCHIVE_DETAIL_PATH = /^\/api\/v1\/fwa\/wars\/([1-9]\d{0,9})\/roster$/;
export const FWA_WAR_ARCHIVE_MAX_GUILDS = 16;
const MAX_ROSTER_SIZE = 50;
const MAX_LOOKUP_BYTES = 524_288;
const MAX_NAME_LENGTH = 80;
const MAX_WAR_ID = 2_147_483_647;
const CANONICAL_TAG = /^#[PYLQGRJCUV0289]{4,15}$/;

export type FwaWarArchiveRow = {
  warId: number;
  warStartTime: Date;
  warEndTime: Date;
  clanTag: string;
  clanName: string | null;
  opponentTag: string;
  opponentName: string | null;
  clanStars: number | null;
  opponentStars: number | null;
  clanDestruction: number | null;
  opponentDestruction: number | null;
};

export type FwaWarArchiveParticipation = {
  guildId: string;
  playerTag: string;
  playerName: string | null;
  playerPosition: number | null;
  townHall: number | null;
};

export type FwaWarArchiveLookup = {
  clanTag: string;
  opponentTag: string | null;
  startTime: Date;
  endTime: Date | null;
  payload: unknown;
};

type SourceScope = { guildIds: readonly string[]; asOf: Date };
type ArchiveListScope = SourceScope & {
  clanTag: string | null;
  take: number;
  after: { endedAt: Date; warId: number } | undefined;
};
type ArchiveRosterRows = {
  war: FwaWarArchiveRow;
  lookup: FwaWarArchiveLookup | null;
  participation: FwaWarArchiveParticipation[];
  participationTruncated: boolean;
};

export type FwaWarArchiveReader = {
  list(input: ArchiveListScope): Promise<FwaWarArchiveRow[]>;
  readRoster(input: SourceScope & { warId: number }): Promise<ArchiveRosterRows | null>;
};

type ArchiveWarQuery = {
  limit: number;
  clanTag: string | null;
  cursorScope: string;
  after: ArchiveListScope["after"];
};

/** Purpose: accept only positive canonical history IDs within PostgreSQL int4 range. */
function parseId(value: string): number {
  const id = /^[1-9]\d{0,9}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(id) || id > MAX_WAR_ID) {
    throw new ApiError(400, "invalid_request", "The archive war ID is invalid.");
  }
  return id;
}

/** Purpose: validate metadata listing parameters and bind the cursor to the selected clan. */
export function parseFwaWarArchiveListQuery(params: URLSearchParams): ArchiveWarQuery {
  assertQueryParams(params, ["clanTag", "limit", "cursor"]);
  const raw = params.get("clanTag");
  const clanTag = raw === null ? null : normalizeClashTagWithHash(raw);
  if (raw !== null && !clanTag) {
    throw new ApiError(400, "invalid_request", "`clanTag` must be a valid Clash clan tag.");
  }
  const cursorScope = `fwa-war-archive:${clanTag ?? "all"}`;
  const cursor = parseKeysetCursor(params, cursorScope);
  return {
    clanTag,
    cursorScope,
    limit: parsePageLimit(params, 25, 50),
    after: cursor ? { endedAt: cursor.at, warId: parseId(cursor.key) } : undefined,
  };
}

/** Purpose: require a bounded, explicit set of authorized guilds, without a caller-controlled scope. */
export function validArchiveGuildScope(guildIds: readonly string[]): boolean {
  return guildIds.length > 0 && guildIds.length <= FWA_WAR_ARCHIVE_MAX_GUILDS &&
    new Set(guildIds).size === guildIds.length && guildIds.every((id) => /^\d{15,22}$/.test(id));
}

/**
 * History has no guildId. An FWA archive-time compliance row (which may still be pending) or
 * exact guild-owned FWA participation is the authorization link. Current tracking is not proof.
 * EXISTS also avoids duplicating a canonical war when several authorized guilds archived it.
 */
async function readOwnedWars(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  input: SourceScope,
  filter: Prisma.Sql,
  take: number,
): Promise<FwaWarArchiveRow[]> {
  if (!validArchiveGuildScope(input.guildIds)) return [];
  const guilds = Prisma.join(input.guildIds);
  return db.$queryRaw<FwaWarArchiveRow[]>`
    SELECT h."warId", h."warStartTime", h."warEndTime", h."clanTag", h."clanName",
      h."opponentTag", h."opponentName", h."clanStars", h."opponentStars",
      h."clanDestruction", h."opponentDestruction"
    FROM "ClanWarHistory" h
    WHERE h."matchType" = 'FWA'
      AND h."warEndTime" > h."warStartTime"
      AND h."warEndTime" <= (CAST(${input.asOf.toISOString()} AS timestamptz) AT TIME ZONE 'UTC')
      AND h."clanTag" ~ '^#[PYLQGRJCUV0289]{4,15}$'
      AND h."opponentTag" ~ '^#[PYLQGRJCUV0289]{4,15}$'
      AND h."clanTag" <> h."opponentTag"
      ${filter}
      AND (
        EXISTS (
          SELECT 1 FROM "WarPlanComplianceEvaluation" e
          WHERE e."warId" = h."warId" AND e."guildId" IN (${guilds})
            AND (e."matchType" IS NULL OR e."matchType" = 'FWA')
        )
        OR EXISTS (
          SELECT 1 FROM "ClanWarParticipation" p
          WHERE p."warId" = h."warId"::text AND p."guildId" IN (${guilds})
            AND p."matchType" = 'FWA'
            AND p."clanTag" = h."clanTag" AND p."opponentTag" = h."opponentTag"
            AND p."warStartTime" = h."warStartTime" AND p."warEndTime" = h."warEndTime"
        )
      )
    ORDER BY h."warEndTime" DESC, h."warId" DESC
    LIMIT ${take}
  `;
}

export const defaultFwaWarArchiveReader: FwaWarArchiveReader = {
  list(input) {
    const clan = input.clanTag ? Prisma.sql`AND h."clanTag" = ${input.clanTag}` : Prisma.empty;
    const cursor = input.after
      ? Prisma.sql`AND (h."warEndTime", h."warId") < ((CAST(${input.after.endedAt.toISOString()} AS timestamptz) AT TIME ZONE 'UTC'), ${input.after.warId})`
      : Prisma.empty;
    return readOwnedWars(prisma, input, Prisma.sql`${clan} ${cursor}`, input.take);
  },
  readRoster(input) {
    // The identity/ownership check and both evidence reads see the same database snapshot.
    return prisma.$transaction(async (tx) => {
      const [war] = await readOwnedWars(tx, input, Prisma.sql`AND h."warId" = ${input.warId}`, 1);
      if (!war) return null;
      const maxRows = input.guildIds.length * MAX_ROSTER_SIZE;
      const [lookups, participation] = await Promise.all([
        // Only this one canonical archived payload is inspected internally. Huge/unsupported legacy
        // payloads fail closed and raw archive data is never put on the wire.
        tx.$queryRaw<FwaWarArchiveLookup[]>`
          SELECT "clanTag", "opponentTag", "startTime", "endTime",
            CASE WHEN octet_length("payload"::text) <= ${MAX_LOOKUP_BYTES} THEN "payload" ELSE NULL END AS payload
          FROM "WarLookup" WHERE "warId" = ${String(war.warId)}
        `,
        tx.clanWarParticipation.findMany({
          where: {
            guildId: { in: [...input.guildIds] },
            warId: String(war.warId),
            clanTag: war.clanTag,
            opponentTag: war.opponentTag,
            matchType: "FWA",
            warStartTime: war.warStartTime,
            warEndTime: war.warEndTime,
          },
          take: maxRows + 1,
          select: { guildId: true, playerTag: true, playerName: true, playerPosition: true, townHall: true },
        }),
      ]);
      return { war, lookup: lookups[0] ?? null, participation, participationTruncated: participation.length > maxRows };
    }, { isolationLevel: "RepeatableRead" });
  },
};

/** Purpose: return only allowlisted archival metadata, preserving unknown versus zero. */
function metadata(war: FwaWarArchiveRow) {
  const inRange = (value: number | null, max: number, integer: boolean) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max &&
      (!integer || Number.isInteger(value)) ? value : null;
  const clanStars = inRange(war.clanStars, 150, true);
  const opponentStars = inRange(war.opponentStars, 150, true);
  const clanDestruction = inRange(war.clanDestruction, 100, false);
  const opponentDestruction = inRange(war.opponentDestruction, 100, false);
  const compare = clanStars === null || opponentStars === null ? null :
    clanStars !== opponentStars ? clanStars - opponentStars :
    clanDestruction === null || opponentDestruction === null ? null : clanDestruction - opponentDestruction;
  return {
    warId: String(war.warId),
    clan: { tag: war.clanTag, name: toPublicText(war.clanName, MAX_NAME_LENGTH) },
    opponent: { tag: war.opponentTag, name: toPublicText(war.opponentName, MAX_NAME_LENGTH) },
    battleStartedAt: war.warStartTime.toISOString(),
    endedAt: war.warEndTime.toISOString(),
    result: compare === null ? null : compare > 0 ? "win" as const : compare < 0 ? "loss" as const : "draw" as const,
    score: { clanStars, opponentStars, clanDestruction, opponentDestruction },
  };
}

type RosterEntry = { tag: string; name: string | null; mapPosition: number | null; townHall: number | null };
type RosterStatus = "complete" | "incomplete" | "unavailable" | "ambiguous";
type Roster = { status: RosterStatus; size: number | null; players: RosterEntry[] | null };

/** Purpose: give an explicit reason without returning partial or unproven members. */
function missingRoster(status: Exclude<RosterStatus, "complete">): Roster {
  return { status, size: null, players: null };
}

/** Purpose: parse the actual ended time from the exact retained lookup proof. */
function payloadEndDate(payload: unknown): Date | null {
  if (!payload || typeof payload !== "object" || !("warMeta" in payload)) return null;
  const meta = payload.warMeta;
  if (!meta || typeof meta !== "object" || !("endTime" in meta) || typeof meta.endTime !== "string") return null;
  return parseCocTime(meta.endTime) ?? (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(meta.endTime) ? new Date(meta.endTime) : null);
}

/** Purpose: disclose only exact, complete guild-owned own-clan roster copies. Never union guilds. */
function roster(rows: ArchiveRosterRows, guildIds: readonly string[]): Roster {
  const { war, lookup } = rows;
  const authorized = rows.participation.filter((row) => guildIds.includes(row.guildId));
  if (rows.participationTruncated) return missingRoster("incomplete");
  if (!lookup || !lookup.payload || authorized.length === 0) return missingRoster("unavailable");
  if (
    lookup.clanTag !== war.clanTag || lookup.opponentTag !== war.opponentTag ||
    lookup.startTime.getTime() !== war.warStartTime.getTime() || lookup.endTime?.getTime() !== war.warEndTime.getTime() ||
    payloadEndDate(lookup.payload)?.getTime() !== war.warEndTime.getTime()
  ) return missingRoster("ambiguous");
  const tags = completeArchiveParticipantsForIdentity({ ...war, payload: lookup.payload });
  if (!tags || tags.length > MAX_ROSTER_SIZE || tags.some((tag) => !CANONICAL_TAG.test(tag))) {
    return missingRoster("incomplete");
  }
  const tagSet = new Set(tags);
  const proven: RosterEntry[][] = [];
  for (const guildId of guildIds) {
    const scoped = authorized.filter((row) => row.guildId === guildId);
    const seen = new Set(scoped.map((row) => row.playerTag));
    if (seen.size !== tagSet.size || seen.size !== scoped.length || [...seen].some((tag) => !tagSet.has(tag))) continue;
    const counts = new Map<number, number>();
    for (const { playerPosition } of scoped) {
      if (playerPosition !== null) counts.set(playerPosition, (counts.get(playerPosition) ?? 0) + 1);
    }
    const entries = scoped.map(({ playerTag, playerName, playerPosition, townHall }) => ({
      tag: playerTag,
      name: toPublicText(playerName, MAX_NAME_LENGTH),
      mapPosition: playerPosition !== null && Number.isInteger(playerPosition) && playerPosition > 0 &&
        playerPosition <= tagSet.size && counts.get(playerPosition) === 1 ? playerPosition : null,
      townHall: townHall !== null && Number.isInteger(townHall) && townHall > 0 && townHall <= 99 ? townHall : null,
    })).sort((a, b) => a.tag.localeCompare(b.tag));
    proven.push(entries);
  }
  if (proven.length === 0) return missingRoster("incomplete");
  // If two authorized complete archives genuinely disagree, do not guess which is authoritative
  // or use one copy to fill the other copy's missing values.
  if (proven.slice(1).some((copy) => JSON.stringify(copy) !== JSON.stringify(proven[0]))) {
    return missingRoster("ambiguous");
  }
  const players = proven[0].sort((a, b) =>
    (a.mapPosition ?? Infinity) - (b.mapPosition ?? Infinity) || a.tag.localeCompare(b.tag),
  );
  return { status: "complete", size: players.length, players };
}

/** Purpose: return a bounded page with query-bound continuation metadata. */
export async function buildFwaWarArchiveList(
  input: SourceScope,
  query: ArchiveWarQuery,
  reader: FwaWarArchiveReader = defaultFwaWarArchiveReader,
) {
  const rows = await reader.list({ ...input, clanTag: query.clanTag, after: query.after, take: query.limit + 1 });
  const page = toPage(rows, query.limit, (war) => encodeKeysetCursor(query.cursorScope, {
    at: war.warEndTime, key: String(war.warId),
  }));
  return { apiVersion: "v1" as const, wars: page.items.map(metadata), nextCursor: page.nextCursor };
}

/** Purpose: disclose one exact, authorized historical own-clan roster or its nonproof status. */
export async function buildFwaWarArchiveRoster(
  input: SourceScope,
  id: string,
  reader: FwaWarArchiveReader = defaultFwaWarArchiveReader,
) {
  const rows = await reader.readRoster({ ...input, warId: parseId(id) });
  if (!rows) throw new ApiError(404, "not_found", "Archived FWA war not found.");
  return { apiVersion: "v1" as const, war: metadata(rows.war), roster: roster(rows, input.guildIds) };
}
