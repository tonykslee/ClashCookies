import { normalizeClanTag } from "../PlayerLinkService";
import { resolveCurrentCwlSeasonKey } from "../CwlRegistryService";
import {
  isRosterSignupWindowOpen,
  ROSTER_DEFAULT_GROUPS,
  rosterService,
  type RosterLifecycleState,
} from "../RosterService";
import {
  listPersistedClanMemberTags,
  readObservedCwlParticipants,
  readPersistedClanRosterEvidence,
} from "../TrackedClanListService";
import { ApiError } from "./apiError";
import { observationFreshness } from "./freshness";
import { assertQueryParams, encodeKeyCursor, parseKeyCursor, parsePageLimit, toPage } from "./pagination";
import { toPublicText } from "./publicLayoutPresentation";

const ROSTER_PAGE_DEFAULT_LIMIT = 25;
const ROSTER_PAGE_MAX_LIMIT = 50;
const SIGNUP_PAGE_DEFAULT_LIMIT = 50;
const SIGNUP_PAGE_MAX_LIMIT = 100;
const VISIBLE_LIFECYCLE_STATES: readonly RosterLifecycleState[] = ["OPEN", "ACTIVE", "CLOSED"];
const VISIBLE_ROSTER_TYPES = ["CWL", "FWA"];
/** Most groups one detail response lists; a longer list is reported as truncated. */
const ROSTER_GROUP_MAX_ROWS = 50;

export type RosterDirectoryQuery = {
  guildId: string;
  types: string[];
  scope: string;
  limit: number;
  after: string | undefined;
};

/** Purpose: validate the index filters before any database work is scheduled. */
export function parseRosterDirectoryQuery(params: URLSearchParams, guildId: string): RosterDirectoryQuery {
  assertQueryParams(params, ["type", "limit", "cursor"]);
  const type = params.get("type");
  if (type !== null && type !== "cwl" && type !== "fwa") {
    throw new ApiError(400, "invalid_request", "`type` must be cwl or fwa.");
  }
  const scope = `rosters:${guildId}:${type ?? "all"}`;
  return {
    guildId,
    types: type ? [type.toUpperCase()] : VISIBLE_ROSTER_TYPES,
    scope,
    limit: parsePageLimit(params, ROSTER_PAGE_DEFAULT_LIMIT, ROSTER_PAGE_MAX_LIMIT),
    after: parseKeyCursor(params, scope),
  };
}

type RosterSummarySource = {
  id: string;
  rosterType: string;
  title: string;
  clanTag: string | null;
  lifecycleState: string;
  endsAt: Date | null;
  visitorSignupOpensAt: Date | null;
};

/**
 * Purpose: publish one roster's allowlisted fields. FWA rosters carry no timestamps and no stored
 * title, so neither can pass a sync schedule through.
 */
function toRosterSummary(roster: RosterSummarySource, signupCount: number, now: Date) {
  const cwl = roster.rosterType === "CWL";
  return {
    id: roster.id,
    type: cwl ? ("cwl" as const) : ("fwa" as const),
    title: cwl ? toPublicText(roster.title, 120) : null,
    clanTag: normalizeClanTag(roster.clanTag ?? "") || null,
    lifecycleState: roster.lifecycleState as RosterLifecycleState,
    signupCount,
    signupWindow: cwl
      ? {
          open: isRosterSignupWindowOpen(
            { lifecycleState: roster.lifecycleState as RosterLifecycleState, endsAt: roster.endsAt },
            now,
          ),
          visitorOpensAt: roster.visitorSignupOpensAt?.toISOString() ?? null,
          closesAt: roster.endsAt?.toISOString() ?? null,
        }
      : null,
  };
}

/** Purpose: serve one bounded page of the configured guild's published rosters. */
export async function buildRosterDirectoryResponse(query: RosterDirectoryQuery, now: Date) {
  const rows = await rosterService.listPublishedGuildRosterPage({
    guildId: query.guildId,
    rosterTypes: query.types,
    lifecycleStates: VISIBLE_LIFECYCLE_STATES,
    after: query.after,
    take: query.limit + 1,
  });
  const { items, nextCursor } = toPage(rows, query.limit, (row) => encodeKeyCursor(query.scope, row.id));
  return {
    apiVersion: "v1" as const,
    rosters: items.map((row) => toRosterSummary(row, row._count.signups, now)),
    nextCursor,
  };
}

export type RosterDetailQuery = {
  guildId: string;
  rosterId: string;
  scope: string;
  limit: number;
  after: string | undefined;
};

/** Purpose: validate signup continuation for one roster. */
export function parseRosterDetailQuery(
  params: URLSearchParams,
  guildId: string,
  rosterId: string,
): RosterDetailQuery {
  assertQueryParams(params, ["limit", "cursor"]);
  const scope = `signups:${rosterId}`;
  return {
    guildId,
    rosterId,
    scope,
    limit: parsePageLimit(params, SIGNUP_PAGE_DEFAULT_LIMIT, SIGNUP_PAGE_MAX_LIMIT),
    after: parseKeyCursor(params, scope),
  };
}

/**
 * Purpose: serve one published roster with a bounded signup page, keeping signups, persisted game
 * membership and observed CWL participation as separate evidence.
 */
export async function buildRosterDetailResponse(query: RosterDetailQuery, now: Date) {
  const roster = await rosterService.findGuildRosterById({
    guildId: query.guildId,
    rosterId: query.rosterId,
  });
  if (
    !roster || !roster.postedAt ||
    !VISIBLE_ROSTER_TYPES.includes(roster.rosterType) ||
    !VISIBLE_LIFECYCLE_STATES.includes(roster.lifecycleState)
  ) throw new ApiError(404, "not_found", "Unknown roster.");

  const cwl = roster.rosterType === "CWL";
  const clanTag = normalizeClanTag(roster.clanTag ?? "") || null;
  const data = await rosterService.readRosterSignupPage({
    rosterId: roster.id,
    after: query.after,
    take: query.limit + 1,
    groupTake: ROSTER_GROUP_MAX_ROWS,
  });
  const { items, nextCursor } = toPage(data.signups, query.limit, (row) =>
    encodeKeyCursor(query.scope, row.playerTag));
  const playerTags = items.map((row) => row.playerTag);
  const season = resolveCurrentCwlSeasonKey(now.getTime());
  const [evidence, memberTags, participants] = await Promise.all([
    clanTag ? readPersistedClanRosterEvidence([clanTag]) : null,
    clanTag ? listPersistedClanMemberTags({ clanTag, playerTags }) : null,
    cwl && clanTag ? readObservedCwlParticipants({ clanTag, season, playerTags }) : null,
  ]);
  const membership = clanTag ? evidence?.get(clanTag) : undefined;
  const membershipKnown = (membership?.count ?? null) !== null;
  const canonicalNames = new Map<string, string>(ROSTER_DEFAULT_GROUPS.map((group) => [group.key, group.name]));

  return {
    apiVersion: "v1" as const,
    roster: toRosterSummary(roster, data.signupCount, now),
    groups: data.groups.map((group) => ({
      id: group.id,
      // A built-in key can be stored with any name, so FWA rosters publish the literal canonical one.
      name: cwl ? toPublicText(group.name, 80) : canonicalNames.get(group.key) ?? null,
      signupCount: data.countByGroupId.get(group.id) ?? 0,
    })),
    groupsTruncated: data.groupsTruncated,
    clanMembership: clanTag
      ? {
          status: membershipKnown ? ("known" as const) : ("unknown" as const),
          freshness: observationFreshness(membershipKnown ? membership?.observedAt : null, now),
        }
      : null,
    // Current event context for the roster clan. A roster records no season, so this binds none to it.
    cwl: cwl && clanTag
      ? {
          season,
          status: participants ? ("observed" as const) : ("unknown" as const),
          eventId: participants?.eventId ?? null,
          observedParticipantCount: participants?.count ?? null,
          observedAt: participants?.observedAt.toISOString() ?? null,
        }
      : null,
    signups: items.map((signup) => ({
      playerTag: signup.playerTag,
      playerName: signup.playerName?.slice(0, 100) ?? null,
      groupId: signup.groupId,
      currentClanMember: membershipKnown ? memberTags?.has(signup.playerTag) ?? false : null,
      observedInCurrentCwlEvent: participants ? participants.observedTags.has(signup.playerTag) : null,
    })),
    nextCursor,
  };
}
