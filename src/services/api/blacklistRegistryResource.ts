import { prisma } from "../../prisma";
import { normalizeClanTag } from "../PlayerLinkService";
import { ApiError } from "./apiError";

export const BLACKLIST_REGISTRY_PATH = "/api/v1/fwa/blacklist-clans";
export const BLACKLIST_REGISTRY_MAX_ROWS = 5_000;
// The allowlisted fields have bounded tag/date/source representations; 1 MiB leaves ample room
// for all 5,000 rows while imposing a hard ceiling on the browser response.
export const BLACKLIST_REGISTRY_MAX_SERIALIZED_BYTES = 1_048_576;

export type BlacklistRegistryRow = {
  clanTag: string;
  active: boolean;
  sourceLabel: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  createdAt: Date;
};

export type BlacklistRegistryReader = {
  listSnapshotRows(input: { take: number }): Promise<BlacklistRegistryRow[]>;
};

// Prisma emits one ordered SELECT. PostgreSQL statement-level MVCC gives every returned row the
// same database snapshot, even if registry writers commit while this query is executing.
const defaultReader: BlacklistRegistryReader = {
  listSnapshotRows: ({ take }) => prisma.blacklistClan.findMany({
    take,
    orderBy: { clanTag: "asc" },
    select: {
      clanTag: true,
      active: true,
      sourceLabel: true,
      firstSeenAt: true,
      lastSeenAt: true,
      createdAt: true,
    },
  }),
};

export type BlacklistRegistryResponse = {
  apiVersion: "v1";
  snapshotObservedAt: string;
  complete: true;
  clans: Array<{
    tag: string;
    active: boolean;
    registeredAt: string;
    firstObservedAt: string;
    lastObservedAt: string;
    source: "confirmed_war" | "manual_or_bulk" | "other";
  }>;
};

/** Purpose: collapse internal audit labels into the API's fixed public source vocabulary. */
function publicSource(label: string): BlacklistRegistryResponse["clans"][number]["source"] {
  if (/^confirmed-war:[1-9]\d*$/.test(label)) return "confirmed_war";
  if (label === "manual-import") return "manual_or_bulk";
  return "other";
}

/** Purpose: reject malformed persisted evidence rather than returning a misleading complete snapshot. */
function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/** Purpose: return one complete bounded snapshot, or fail without exposing a partial registry. */
export async function buildBlacklistRegistryResponse(
  now: () => Date,
  reader: BlacklistRegistryReader = defaultReader,
): Promise<BlacklistRegistryResponse> {
  const rows = await reader.listSnapshotRows({ take: BLACKLIST_REGISTRY_MAX_ROWS + 1 });
  if (rows.length > BLACKLIST_REGISTRY_MAX_ROWS) {
    throw new ApiError(503, "data_unavailable", "The registry snapshot is temporarily unavailable.");
  }

  const seen = new Set<string>();
  const clans = rows.map((row) => {
    const tag = normalizeClanTag(row.clanTag);
    if (
      !tag || seen.has(tag) || typeof row.active !== "boolean" ||
      typeof row.sourceLabel !== "string" ||
      !validDate(row.createdAt) || !validDate(row.firstSeenAt) || !validDate(row.lastSeenAt)
    ) {
      throw new ApiError(503, "data_unavailable", "The registry snapshot is temporarily unavailable.");
    }
    seen.add(tag);
    return {
      tag,
      active: row.active,
      registeredAt: row.createdAt.toISOString(),
      firstObservedAt: row.firstSeenAt.toISOString(),
      lastObservedAt: row.lastSeenAt.toISOString(),
      source: publicSource(row.sourceLabel),
    };
  }).sort((left, right) => left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0);

  const response: BlacklistRegistryResponse = {
    apiVersion: "v1",
    snapshotObservedAt: now().toISOString(),
    complete: true,
    clans,
  };
  if (Buffer.byteLength(`${JSON.stringify(response)}\n`, "utf8") > BLACKLIST_REGISTRY_MAX_SERIALIZED_BYTES) {
    throw new ApiError(503, "data_unavailable", "The registry snapshot is temporarily unavailable.");
  }
  return response;
}
