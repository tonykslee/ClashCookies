import { normalizeClanTag } from "../PlayerLinkService";
import { listCwlClanRegistryPage, resolveCurrentCwlSeasonKey } from "../CwlRegistryService";
import {
  findTrackedClanIdentity,
  listFwaClanDirectoryPage,
  listPersistedClanMembers,
  readObservedCwlCountsForClanTags,
  readPersistedClanRosterEvidence,
  type PersistedClanRosterEvidence,
} from "../TrackedClanListService";
import { ApiError } from "./apiError";
import { observationFreshness } from "./freshness";
import {
  assertQueryParams,
  encodeKeysetCursor,
  parseKeysetCursor,
  parsePageLimit,
  toPage,
  type KeysetPosition,
} from "./pagination";
import { toPublicText } from "./publicLayoutPresentation";

const CLAN_PAGE_DEFAULT_LIMIT = 25;
const CLAN_PAGE_MAX_LIMIT = 50;
/** A clan holds at most 50 members, so one response is always the whole roster. */
const CLAN_MEMBER_CAPACITY = 50;
/** One emoji: a pictograph or ZWJ sequence, a regional-indicator flag, or a keycap. */
const UNICODE_EMOJI_PATTERN =
  /^(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F\u20E3)$/u;

export type ClanDirectoryQuery = {
  type: "fwa" | "cwl";
  season: string | null;
  scope: string;
  limit: number;
  after: KeysetPosition | undefined;
};

/** Purpose: validate the directory filters before any database work is scheduled. */
export function parseClanDirectoryQuery(params: URLSearchParams, now: Date): ClanDirectoryQuery {
  assertQueryParams(params, ["type", "limit", "cursor"]);
  const type = params.get("type");
  if (type !== "fwa" && type !== "cwl") {
    throw new ApiError(400, "invalid_request", "`type` is required and must be fwa or cwl.");
  }
  // The season is part of the cursor, so a traversal cannot continue into another season.
  const season = type === "cwl" ? resolveCurrentCwlSeasonKey(now.getTime()) : null;
  const scope = season ? `clans:cwl:${season}` : "clans:fwa";
  return {
    type,
    season,
    scope,
    limit: parsePageLimit(params, CLAN_PAGE_DEFAULT_LIMIT, CLAN_PAGE_MAX_LIMIT),
    after: parseKeysetCursor(params, scope),
  };
}

/**
 * Purpose: publish a single unicode emoji only. The stored badge can be any text the command
 * accepted, and custom emoji are Discord configuration.
 */
function toPublicBadge(badge: string | null): string | null {
  const value = badge?.trim() ?? "";
  return value.length <= 16 && UNICODE_EMOJI_PATTERN.test(value) ? value : null;
}

/** Purpose: report the persisted member count without turning missing evidence into zero. */
function toMemberCount(evidence: PersistedClanRosterEvidence | undefined, now: Date) {
  const count = evidence?.count ?? null;
  return { count, freshness: observationFreshness(count === null ? null : evidence?.observedAt, now) };
}

/** Purpose: serve one bounded page of the tracked clan registry of one kind. */
export async function buildClanDirectoryResponse(query: ClanDirectoryQuery, now: Date) {
  const page = { take: query.limit + 1, after: query.after };
  const rows: {
    tag: string;
    name: string | null;
    shortName: string | null;
    clanBadge: string | null;
    leagueLabel: string | null;
    createdAt: Date;
  }[] = query.season
    ? (await listCwlClanRegistryPage({ season: query.season, ...page })).map((row) => ({
        ...row,
        shortName: null,
        clanBadge: null,
      }))
    : (await listFwaClanDirectoryPage(page)).map((row) => ({ ...row, leagueLabel: null }));
  const { items, nextCursor } = toPage(rows, query.limit, (row) =>
    encodeKeysetCursor(query.scope, { at: row.createdAt, key: row.tag }));
  const tags = items.map((row) => normalizeClanTag(row.tag));
  const [members, observed] = await Promise.all([
    readPersistedClanRosterEvidence(tags),
    query.season ? readObservedCwlCountsForClanTags({ clanTags: tags, season: query.season }) : null,
  ]);

  return {
    apiVersion: "v1" as const,
    type: query.type,
    season: query.season,
    clans: items.map((row, index) => {
      const tag = tags[index];
      const participants = observed?.get(tag);
      return {
        tag,
        name: row.name?.slice(0, 100) ?? null,
        shortName: toPublicText(row.shortName, 32),
        badge: toPublicBadge(row.clanBadge),
        leagueLabel: row.leagueLabel?.slice(0, 50) ?? null,
        currentMembers: toMemberCount(members.get(tag), now),
        observedCwlParticipants: observed
          ? {
              count: participants?.count ?? null,
              observedAt: participants?.observedAt.toISOString() ?? null,
            }
          : null,
      };
    }),
    nextCursor,
  };
}

/** Purpose: serve the persisted game roster of one tracked clan, never a live read. */
export async function buildClanMembersResponse(clanTag: string, now: Date) {
  const tag = normalizeClanTag(clanTag);
  const clan = tag
    ? await findTrackedClanIdentity({ tag, season: resolveCurrentCwlSeasonKey(now.getTime()) })
    : null;
  if (!clan) throw new ApiError(404, "not_found", "Unknown tracked clan.");

  const [evidence, rows] = await Promise.all([
    readPersistedClanRosterEvidence([tag]),
    listPersistedClanMembers({ clanTag: tag, take: CLAN_MEMBER_CAPACITY + 1 }),
  ]);
  const roster = evidence.get(tag);
  const known = (roster?.count ?? null) !== null;

  return {
    apiVersion: "v1" as const,
    clan: { tag, name: clan.name?.slice(0, 100) ?? null },
    currentMembers: {
      status: known ? ("known" as const) : ("unknown" as const),
      freshness: observationFreshness(known ? roster?.observedAt : null, now),
      truncated: rows.length > CLAN_MEMBER_CAPACITY,
      accounts: rows.slice(0, CLAN_MEMBER_CAPACITY).map((row) => ({
        tag: row.playerTag,
        name: row.playerName.slice(0, 100),
        townHall: row.townHall,
      })),
    },
  };
}
