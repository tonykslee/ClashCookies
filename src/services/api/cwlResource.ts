import { Prisma } from "@prisma/client";
import { prisma } from "../../prisma";
import { cwlEventResolutionService } from "../CwlEventResolutionService";
import { findCwlTrackedClan, resolveCurrentCwlSeasonKey } from "../CwlRegistryService";
import { cwlRotationService } from "../CwlRotationService";
import { cwlStateService } from "../CwlStateService";
import { normalizeClanTag } from "../PlayerLinkService";
import { resolveCwlBattleDayBoundary } from "../RemainingCwlService";
import { ApiError } from "./apiError";
import { observationFreshness } from "./freshness";
import { assertQueryParams, encodeKeyCursor, parseKeyCursor, parsePageLimit, toPage } from "./pagination";

const PARTICIPANT_PAGE_DEFAULT_LIMIT = 50;
const PARTICIPANT_PAGE_MAX_LIMIT = 100;
const LAST_ROUND_DAY = 7;

type Phase = "preparation" | "battle_day" | "ended" | "unknown";

type CwlScope = {
  db: Prisma.TransactionClient;
  season: string;
  clanTag: string;
  eventInstanceId: string | null;
  header: {
    apiVersion: "v1";
    season: string;
    clan: { tag: string; name: string | null };
    eventInstanceId: string | null;
  };
};

/**
 * Purpose: resolve the tracked clan and its exact current-season event once, then run every read in
 * the same database snapshot so a rollover or plan replacement cannot mix two states.
 */
async function withCwlScope<T>(rawTag: string, now: Date, read: (scope: CwlScope) => Promise<T>): Promise<T> {
  const clanTag = normalizeClanTag(rawTag);
  const season = resolveCurrentCwlSeasonKey(now.getTime());
  return prisma.$transaction(
    async (db) => {
      const clan = clanTag ? await findCwlTrackedClan({ season, clanTag, db }) : null;
      if (!clan) throw new ApiError(404, "not_found", "Unknown tracked CWL clan.");
      const event = await cwlEventResolutionService.resolveCurrentCwlEventForClan({ clanTag, db });
      const eventInstanceId = event?.season === season ? event.id : null;
      return read({
        db,
        season,
        clanTag,
        eventInstanceId,
        header: {
          apiVersion: "v1",
          season,
          clan: { tag: clanTag, name: clan.name?.slice(0, 100) ?? null },
          eventInstanceId,
        },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Purpose: classify only the stored round states that have a known meaning. */
function toPhase(roundState: string): Phase {
  const state = roundState.toLowerCase();
  if (state.includes("preparation")) return "preparation";
  if (state.includes("inwar")) return "battle_day";
  return state.includes("warended") ? "ended" : "unknown";
}

type ObservedRound = {
  roundDay: number;
  roundState: string;
  opponentTag: string | null;
  opponentName: string | null;
  preparationStartTime: Date | null;
  startTime: Date | null;
  endTime: Date | null;
  sourceUpdatedAt: Date;
  teamSize?: number | null;
  attacksPerMember?: number;
};

type ObservedMember = {
  playerTag: string;
  playerName: string;
  mapPosition: number | null;
  townHall: number | null;
  attacksUsed?: number;
  attacksAvailable?: number;
  subbedIn: boolean;
};

/** Purpose: accept attack counts only when they are possible under the round's stored allowance. */
function validAttackCounts(
  member: ObservedMember,
  allowance: number | undefined,
): { used: number; available: number } | null {
  const used = member.attacksUsed;
  const available = member.attacksAvailable;
  return Number.isInteger(used) && Number.isInteger(available) &&
    used! >= 0 && available! >= 1 && used! <= available! &&
    (allowance === undefined || available === allowance)
    ? { used: used!, available: available! }
    : null;
}

/** Purpose: require an observation made inside a battle day that is still running. */
function isOpenBattleDay(round: ObservedRound, observedAt: string | null, now: Date): boolean {
  const start = round.startTime?.getTime() ?? NaN;
  const end = round.endTime?.getTime() ?? NaN;
  // Comparisons with a missing or invalid time are false. An unusable observation has no timestamp.
  return observedAt !== null && start < end && now.getTime() < end &&
    start <= Date.parse(observedAt) && start <= now.getTime();
}

/**
 * Purpose: publish one observed round. Preparation placeholders never become attack counts,
 * remaining attacks exist only inside an open battle day, and incomplete or contradictory lineups
 * publish no totals. `lineupDated` is false when the header timestamp does not cover the members.
 */
function presentRound(
  round: ObservedRound,
  members: readonly ObservedMember[],
  now: Date,
  lineupDated = true,
) {
  const phase = toPhase(round.roundState);
  const boundary = resolveCwlBattleDayBoundary(round);
  const boundaryAt = boundary.battleDayStartsAt ?? boundary.battleDayEndsAt;
  // The stored phase is over, so the observation no longer describes the war.
  const overdue = boundaryAt !== null && boundaryAt.getTime() <= now.getTime();
  const freshness = observationFreshness(round.sourceUpdatedAt, now);
  const counted = phase === "battle_day" || phase === "ended";
  const open = phase === "battle_day" && isOpenBattleDay(round, freshness.observedAt, now);
  const roundFreshness = overdue && freshness.status === "fresh"
    ? { ...freshness, status: "stale" as const }
    : freshness;
  const lineup = members.filter((member) => member.subbedIn).map((member) => {
    const counts = counted ? validAttackCounts(member, round.attacksPerMember) : null;
    return {
      tag: member.playerTag,
      name: member.playerName.slice(0, 100),
      townHall: member.townHall,
      mapPosition: member.mapPosition,
      attacksUsed: counts?.used ?? null,
      attacksAvailable: counts?.available ?? null,
      attacksRemaining: counts && open ? counts.available - counts.used : null,
    };
  });
  const teamSize = Number.isInteger(round.teamSize) && round.teamSize! > 0 ? round.teamSize! : null;
  const complete = teamSize === null ? null : lineup.length === teamSize;
  const totalled = counted && complete === true;
  /** Purpose: add one attack column only when every lineup entry has evidence. */
  const total = (field: "attacksUsed" | "attacksAvailable" | "attacksRemaining") =>
    totalled && lineup.every((entry) => entry[field] !== null)
      ? lineup.reduce((sum, entry) => sum + entry[field]!, 0)
      : null;

  return {
    roundDay: round.roundDay,
    phase,
    opponent: {
      tag: round.opponentTag,
      name: round.opponentName?.slice(0, 100) ?? null,
    },
    preparationStartsAt: round.preparationStartTime?.toISOString() ?? null,
    startsAt: round.startTime?.toISOString() ?? null,
    endsAt: round.endTime?.toISOString() ?? null,
    freshness: roundFreshness,
    lineupFreshness: lineupDated ? roundFreshness : { status: "unknown" as const, observedAt: null },
    teamSize,
    lineupComplete: complete,
    attacksUsed: total("attacksUsed"),
    attacksAvailable: total("attacksAvailable"),
    attacksRemaining: total("attacksRemaining"),
    lineup,
  };
}

export type CwlRotationQuery = { tag: string; day: number | null };

/** Purpose: validate the optional day filter before any database work is scheduled. */
export function parseCwlRotationQuery(params: URLSearchParams, tag: string): CwlRotationQuery {
  assertQueryParams(params, ["day"]);
  const day = params.get("day");
  if (day !== null && !/^[1-7]$/.test(day)) {
    throw new ApiError(400, "invalid_request", "`day` must be an integer from 1 to 7.");
  }
  return { tag, day: day === null ? null : Number(day) };
}

type PlanAssignments = NonNullable<Awaited<ReturnType<typeof cwlRotationService.readActivePlanAssignments>>>;

/** Purpose: list each day's starters and substitutes with the same visibility rule `/cwl rotations show` uses. */
function presentPlanDays(plan: PlanAssignments) {
  const pool = new Map(plan.days.flatMap((day) => day.members.map((member) => [member.playerTag, member])));
  const days = plan.days.map((day) => {
    const starting = new Set(day.members.map((member) => member.playerTag));
    const bench = [...pool.values()]
      .filter((member) => !starting.has(member.playerTag))
      .sort((left, right) => left.playerTag.localeCompare(right.playerTag));
    const rows = [...day.members, ...bench].map((member) => ({
      ...member,
      subbedOut: !starting.has(member.playerTag),
    }));
    return { roundDay: day.roundDay, lineupSize: day.lineupSize, rows };
  });
  return days.map((day) => ({
    roundDay: day.roundDay,
    lineupSize: day.lineupSize,
    planned: cwlRotationService
      .getVisibleRotationShowDayRows({ excludedPlayerTags: plan.excludedPlayerTags, days, day })
      .map((row) => ({
        tag: row.playerTag,
        name: row.playerName.slice(0, 100),
        assignment: row.subbedOut ? ("substitute" as const) : ("starting" as const),
      })),
  }));
}

/** Purpose: report what was observed for one day, separately from what was planned. */
async function readObservedDay(scope: CwlScope, eventInstanceId: string, roundDay: number, now: Date) {
  const observation = await cwlStateService.getDayObservation({
    clanTag: scope.clanTag,
    season: scope.season,
    eventInstanceId,
    roundDay,
    memberSeason: scope.season,
    db: scope.db,
  });
  // Another season's row, or a header whose members are not stored, is not a lineup.
  if (!observation || observation.owner.season !== scope.season || observation.lineup.members.length === 0) {
    return { roundDay, status: "unknown" as const, source: null, round: null };
  }
  const sources = {
    current: "current_round",
    history: "completed_round",
    prep: "preparation_snapshot",
  } as const;
  return {
    roundDay,
    status: "observed" as const,
    source: sources[observation.source],
    // Completed headers and their members are written separately, so only the header is dated.
    round: presentRound(observation.owner, observation.lineup.members, now, observation.source !== "history"),
  };
}

/** Purpose: serve the active plan of the current event, with observed evidence for a selected day. */
export async function buildCwlRotationResponse(query: CwlRotationQuery, now: Date) {
  return withCwlScope(query.tag, now, async (scope) => {
    const { eventInstanceId } = scope;
    if (!eventInstanceId) {
      return { ...scope.header, status: "no_event" as const, plan: null, days: [], observed: null };
    }
    const plan = await cwlRotationService.readActivePlanAssignments({
      clanTag: scope.clanTag,
      season: scope.season,
      eventInstanceId,
      db: scope.db,
    });
    const days = plan ? presentPlanDays(plan) : [];
    return {
      ...scope.header,
      status: plan ? ("planned" as const) : ("no_plan" as const),
      plan: plan ? { version: plan.version, createdAt: plan.createdAt.toISOString() } : null,
      days: query.day === null ? days : days.filter((day) => day.roundDay === query.day),
      observed: query.day === null ? null : await readObservedDay(scope, eventInstanceId, query.day, now),
    };
  });
}

/**
 * Purpose: serve the observed current round, plus the overlapping next preparation. A finished event
 * reports its stored final day; anything else without a current round stays unknown.
 */
export async function buildCwlRoundResponse(tag: string, now: Date) {
  return withCwlScope(tag, now, async (scope) => {
    const empty = { ...scope.header, round: null, nextPreparation: null };
    const { eventInstanceId } = scope;
    if (!eventInstanceId) return { ...empty, status: "no_event" as const };
    const input = { clanTag: scope.clanTag, season: scope.season, eventInstanceId, db: scope.db };

    const current = await cwlStateService.getCurrentRoundForClan(input);
    if (!current || current.season !== scope.season) {
      const final = await cwlStateService.getDayObservation({
        ...input, roundDay: LAST_ROUND_DAY, memberSeason: scope.season,
      });
      if (
        final?.source !== "history" || final.owner.season !== scope.season ||
        toPhase(final.owner.roundState) !== "ended"
      ) return { ...empty, status: "unknown" as const };
      const round = presentRound(final.owner, final.lineup.members, now, false);
      return { ...empty, status: round.phase, round };
    }

    const round = presentRound(
      current,
      current.members.filter((member) =>
        member.season === scope.season && member.roundDay === current.roundDay),
      now,
    );
    const prep = await cwlStateService.getCurrentPreparationSnapshotForClan(input);
    return {
      ...scope.header,
      status: round.phase,
      round,
      nextPreparation: prep && prep.season === scope.season && prep.roundDay > current.roundDay
        ? presentRound(prep, prep.members, now)
        : null,
    };
  });
}

export type CwlParticipantsQuery = {
  tag: string;
  scope: string;
  limit: number;
  /** The event and last player tag the cursor was issued for. */
  after: { eventInstanceId: string; playerTag: string } | null;
};

/** Purpose: build the one error for a cursor that no longer matches the list. */
function staleCursor(): ApiError {
  return new ApiError(400, "invalid_request", "The cursor is not valid for this list. Start again without it.");
}

/** Purpose: validate participant continuation for one clan before any database work is scheduled. */
export function parseCwlParticipantsQuery(params: URLSearchParams, tag: string): CwlParticipantsQuery {
  assertQueryParams(params, ["limit", "cursor"]);
  const scope = `cwl-participants:${normalizeClanTag(tag)}`;
  const key = parseKeyCursor(params, scope);
  const [eventInstanceId, playerTag] = key?.split("|") ?? [];
  if (key !== undefined && (!eventInstanceId || !playerTag)) throw staleCursor();
  return {
    tag,
    scope,
    limit: parsePageLimit(params, PARTICIPANT_PAGE_DEFAULT_LIMIT, PARTICIPANT_PAGE_MAX_LIMIT),
    after: key === undefined ? null : { eventInstanceId, playerTag },
  };
}

/** Purpose: serve one bounded page of the current event's observed season roster. */
export async function buildCwlParticipantsResponse(query: CwlParticipantsQuery, now: Date) {
  return withCwlScope(query.tag, now, async (scope) => {
    const { eventInstanceId } = scope;
    if (query.after && query.after.eventInstanceId !== eventInstanceId) throw staleCursor();
    const data = eventInstanceId
      ? await cwlStateService.readSeasonParticipantPage({
          clanTag: scope.clanTag,
          season: scope.season,
          eventInstanceId,
          after: query.after?.playerTag,
          take: query.limit + 1,
          db: scope.db,
        })
      : null;
    const { items, nextCursor } = toPage(data?.rows ?? [], query.limit, (row) =>
      encodeKeyCursor(query.scope, `${eventInstanceId}|${row.playerTag}`));
    return {
      ...scope.header,
      status: !eventInstanceId ? ("no_event" as const) : data ? ("observed" as const) : ("unknown" as const),
      freshness: observationFreshness(data?.reconciledAt, now),
      participantCount: data?.count ?? null,
      participants: items.map((row) => ({
        tag: row.playerTag,
        name: row.playerName?.slice(0, 100) ?? null,
        townHall: row.townHall,
        observedLineupDays: row.daysParticipated,
        lastObservedRoundDay: row.lastRoundDay,
      })),
      nextCursor,
    };
  });
}
