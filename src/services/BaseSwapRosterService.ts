import { prisma } from "../prisma";
import { CoCService } from "./CoCService";
import { cwlStateService } from "./CwlStateService";
import { resolveCurrentCwlSeasonKey } from "./CwlRegistryService";
import { listCwlTrackedClansForSeason } from "./CwlRegistryService";
import { listFwaTrackedClansForDisplay } from "./TrackedClanListService";
import {
  normalizeClanTag,
  normalizePersistedPlayerName,
} from "./PlayerLinkService";
import { listPlayerLinksForClanMembers } from "./PlayerLinkService";
import { parseCocApiTime } from "../utils/cocTime";

export type BaseSwapClanKind = "FWA" | "CWL";

export type BaseSwapRosterMember = {
  position: number;
  playerTag: string;
  playerName: string;
  townhallLevel: number | null;
  discordUserId: string | null;
};

export type BaseSwapPhaseTiming = {
  warState: string;
  prepEndMs: number | null;
  warEndMs: number | null;
};

/** Purpose: identify the exact persisted CWL lineup a base-swap roster was resolved from. */
export type BaseSwapCwlLineupIdentity = {
  season: string;
  roundDay: number;
  roundState: string;
  source: "preparation_snapshot" | "current_round";
  opponentTag: string | null;
  startTime: Date | null;
  sourceUpdatedAt: Date | null;
};

/** Purpose: lineup member whose in-game map position is missing or conflicting, so it is never position-addressable. */
export type BaseSwapUnpositionedMember = Omit<BaseSwapRosterMember, "position">;

export type BaseSwapRosterResolution = {
  clanKind: BaseSwapClanKind;
  clanTag: string;
  clanName: string;
  rosterMembers: BaseSwapRosterMember[];
  /** CWL only: lineup members with a missing or duplicated map position (selectable only through preview correction). */
  unpositionedMembers?: BaseSwapUnpositionedMember[];
  /** CWL only: identity of the persisted lineup the positions came from. */
  cwlLineup?: BaseSwapCwlLineupIdentity | null;
  phaseTiming: BaseSwapPhaseTiming | null;
  /** FWA only: every war position 1..teamSize resolved to a distinct account. */
  rosterComplete?: boolean;
  currentWarIdentity: {
    warId: string | number | null;
    opponentTag: string | null;
    state: string | null;
    prepStartTime: Date | null;
    startTime: Date | null;
    endTime: Date | null;
  } | null;
};

export type BaseSwapRosterResolutionResult =
  | {
      ok: true;
      roster: BaseSwapRosterResolution;
    }
  | {
      ok: false;
      error: string;
    };

export type BaseSwapClanAutocompleteChoice = {
  name: string;
  value: string;
};

type ParsedBaseSwapClanReference = {
  clanKind?: BaseSwapClanKind;
  clanTag: string;
};

type FwaBaseSwapResolution = {
  clanKind: "FWA";
  clanTag: string;
  clanName: string;
  rosterMembers: BaseSwapRosterMember[];
  phaseTiming: BaseSwapPhaseTiming | null;
};

type CwlBaseSwapResolution = {
  clanKind: "CWL";
  clanTag: string;
  clanName: string;
  rosterMembers: BaseSwapRosterMember[];
  phaseTiming: BaseSwapPhaseTiming | null;
};

function normalizeDisplayName(input: string | null | undefined): string | null {
  return normalizePersistedPlayerName(input);
}

function formatClanTagForDisplay(input: string): string {
  const normalized = normalizeClanTag(input);
  return normalized || String(input ?? "").trim();
}

function normalizeBaseSwapClanReference(input: string): ParsedBaseSwapClanReference | null {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;

  const explicitMatch = trimmed.match(/^(fwa|cwl)\s*:\s*(.+)$/i);
  if (explicitMatch) {
    const clanKind = String(explicitMatch[1] ?? "").trim().toUpperCase();
    const clanTag = normalizeClanTag(String(explicitMatch[2] ?? "")).replace(/^#/, "");
    if (!clanTag || (clanKind !== "FWA" && clanKind !== "CWL")) {
      return null;
    }
    return {
      clanKind: clanKind as BaseSwapClanKind,
      clanTag,
    };
  }

  const clanTag = normalizeClanTag(trimmed).replace(/^#/, "");
  if (!clanTag) return null;
  return { clanTag };
}

function buildBaseSwapAutocompleteLabel(input: {
  clanKind: BaseSwapClanKind;
  clanTag: string;
  clanName: string | null;
  season: string;
  isAmbiguous: boolean;
}): string {
  const clanName = normalizeDisplayName(input.clanName);
  const baseLabel = clanName ? `${clanName} (${input.clanTag})` : input.clanTag;
  if (input.clanKind === "CWL") {
    return `${baseLabel} [CWL ${input.season}]`.slice(0, 100);
  }
  if (input.isAmbiguous) {
    return `${baseLabel} [FWA]`.slice(0, 100);
  }
  return baseLabel.slice(0, 100);
}

function buildBaseSwapAutocompleteValue(input: {
  clanKind: BaseSwapClanKind;
  clanTag: string;
}): string {
  return `${input.clanKind.toLowerCase()}:${input.clanTag}`;
}

function toPositiveIntegerOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const parsed = Math.trunc(value);
  return parsed > 0 ? parsed : null;
}

/**
 * Purpose: split a persisted CWL lineup into position-addressable members and unpositioned members.
 * A member is addressable only when its persisted map position is a positive integer held by exactly one member;
 * missing or duplicated positions are never fabricated or silently resolved to one of the claimants.
 */
export function partitionCwlLineupByMapPosition(
  members: ReadonlyArray<BaseSwapUnpositionedMember & { mapPosition: number | null | undefined }>,
): {
  positioned: BaseSwapRosterMember[];
  unpositioned: BaseSwapUnpositionedMember[];
} {
  const seenTags = new Set<string>();
  const uniqueMembers = members.filter((member) => {
    if (seenTags.has(member.playerTag)) return false;
    seenTags.add(member.playerTag);
    return true;
  });
  const claimsByPosition = new Map<number, number>();
  const positionOf = (value: number | null | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) && Math.trunc(value) > 0
      ? Math.trunc(value)
      : null;
  for (const member of uniqueMembers) {
    const position = positionOf(member.mapPosition);
    if (position === null) continue;
    claimsByPosition.set(position, (claimsByPosition.get(position) ?? 0) + 1);
  }
  const positioned: BaseSwapRosterMember[] = [];
  const unpositioned: BaseSwapUnpositionedMember[] = [];
  for (const member of uniqueMembers) {
    const { mapPosition, ...rest } = member;
    const position = positionOf(mapPosition);
    if (position !== null && claimsByPosition.get(position) === 1) {
      positioned.push({ ...rest, position });
    } else {
      unpositioned.push(rest);
    }
  }
  positioned.sort((a, b) => a.position - b.position);
  return { positioned, unpositioned };
}

function buildPhaseTimingLineSource(input: {
  roundState: string | null;
  startTime: Date | null;
  endTime: Date | null;
}): BaseSwapPhaseTiming | null {
  const state = String(input.roundState ?? "").trim();
  if (!state) return null;
  return {
    warState: state,
    prepEndMs: input.startTime?.getTime() ?? null,
    warEndMs: input.endTime?.getTime() ?? null,
  };
}

function mapFwaCurrentWarRosterMember(input: {
  member: {
    mapPosition?: number | null;
    tag?: string | null;
    name?: string | null;
    townhallLevel?: number | null;
    townHallLevel?: number | null;
  };
}): BaseSwapRosterMember | null {
  const position =
    typeof input.member.mapPosition === "number" &&
    Number.isFinite(input.member.mapPosition)
      ? Math.trunc(input.member.mapPosition)
      : null;
  const playerTag = normalizeClanTag(String(input.member.tag ?? ""));
  if (!position || position <= 0 || !playerTag) return null;
  const playerName = normalizeDisplayName(input.member.name) ?? "Unknown";
  const rawTownhall = input.member.townhallLevel ?? input.member.townHallLevel;
  return {
    position,
    playerTag,
    playerName,
    townhallLevel: toPositiveIntegerOrNull(rawTownhall),
    discordUserId: null,
  };
}

function isBaseSwapRosterMember(
  member: BaseSwapRosterMember | null,
): member is BaseSwapRosterMember {
  return member !== null;
}

function resolveLiveWarStartDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsedMs = parseCocApiTime(value.trim());
  return parsedMs === null ? null : new Date(parsedMs);
}

function resolveVerifiedFwaCurrentWarIdentity(input: {
  persisted: {
    warId?: string | number | null;
    opponentTag?: string | null;
    state?: string | null;
    prepStartTime?: Date | null;
    startTime?: Date | null;
    endTime?: Date | null;
  } | null;
  live: {
    startTime?: unknown;
    opponent?: { tag?: unknown } | null;
  } | null;
  clanTag: string;
}): BaseSwapRosterResolution["currentWarIdentity"] {
  const persisted = input.persisted;
  const live = input.live;
  const persistedStart = persisted?.startTime instanceof Date && Number.isFinite(persisted.startTime.getTime())
    ? persisted.startTime
    : null;
  const liveStart = resolveLiveWarStartDate(live?.startTime);
  const persistedOpponent = normalizeClanTag(String(persisted?.opponentTag ?? ""));
  const liveOpponent = normalizeClanTag(String(live?.opponent?.tag ?? ""));
  if (!persisted || !persistedStart || !liveStart || !persistedOpponent || !liveOpponent) {
    console.debug(
      `[fwa base-swap] current-war identity unavailable clan=#${input.clanTag} reason=missing_identity persistedStart=${persistedStart?.toISOString() ?? "missing"} liveStart=${liveStart?.toISOString() ?? "missing"} persistedOpponent=${persistedOpponent || "missing"} liveOpponent=${liveOpponent || "missing"}`,
    );
    return null;
  }
  if (persistedStart.getTime() !== liveStart.getTime() || persistedOpponent !== liveOpponent) {
    console.debug(
      `[fwa base-swap] current-war identity rejected clan=#${input.clanTag} reason=live_mismatch persistedStart=${persistedStart.toISOString()} liveStart=${liveStart.toISOString()} persistedOpponent=${persistedOpponent} liveOpponent=${liveOpponent}`,
    );
    return null;
  }
  return {
    warId: persisted.warId ?? null,
    opponentTag: persisted.opponentTag ?? null,
    state: String(persisted.state ?? "").trim() || null,
    prepStartTime: persisted.prepStartTime ?? null,
    startTime: persisted.startTime ?? null,
    endTime: persisted.endTime ?? null,
  };
}

async function loadFwaBaseSwapRoster(input: {
  clanTag: string;
  guildId: string;
  cocService: CoCService;
}): Promise<BaseSwapRosterResolutionResult> {
  const trackedClan = await prisma.trackedClan.findFirst({
    where: {
      OR: [
        { tag: { equals: `#${input.clanTag}`, mode: "insensitive" } },
        { tag: { equals: input.clanTag, mode: "insensitive" } },
      ],
    },
    select: { tag: true, name: true },
  });
  if (!trackedClan) {
    return {
      ok: false,
      error: `Clan ${formatClanTagForDisplay(input.clanTag)} is not in tracked FWA clans.`,
    };
  }

  const currentWarRow = await prisma.currentWar.findFirst({
    where: {
      guildId: input.guildId,
      OR: [{ clanTag: `#${input.clanTag}` }, { clanTag: input.clanTag }],
    },
    orderBy: [{ updatedAt: "desc" }],
    select: {
      warId: true,
      opponentTag: true,
      state: true,
      prepStartTime: true,
      startTime: true,
      endTime: true,
    },
  });

  const war = await input.cocService.getCurrentWar(input.clanTag).catch(() => null);
  if (
    !war ||
    !war.clan ||
    !Array.isArray(war.clan.members) ||
    war.clan.members.length === 0
  ) {
    return {
      ok: false,
      error: `No active current war roster found for ${formatClanTagForDisplay(input.clanTag)}.`,
    };
  }

  const roster = war.clan.members
    .map((member) => mapFwaCurrentWarRosterMember({ member }))
    .filter(isBaseSwapRosterMember)
    .sort((a, b) => a.position - b.position);

  const teamSize = toPositiveIntegerOrNull(war.teamSize);
  const rosterComplete =
    teamSize !== null &&
    war.clan.members.length === teamSize &&
    roster.length === teamSize &&
    new Set(roster.map((member) => member.playerTag)).size === teamSize &&
    new Set(roster.map((member) => member.position)).size === teamSize &&
    roster.every((member) => member.position <= teamSize);

  const links = await listPlayerLinksForClanMembers({
    memberTagsInOrder: roster.map((member) => member.playerTag),
  });
  const linkByTag = new Map(
    links.map((link) => [normalizeClanTag(link.playerTag), link]),
  );
  const rosterMembers = roster.map((member) => ({
    ...member,
    discordUserId: linkByTag.get(member.playerTag)?.discordUserId ?? null,
  }));

  const verifiedCurrentWarIdentity = resolveVerifiedFwaCurrentWarIdentity({
    persisted: currentWarRow,
    live: war,
    clanTag: input.clanTag,
  });

  return {
    ok: true,
    roster: {
      clanKind: "FWA",
      clanTag: input.clanTag,
      clanName: normalizeDisplayName(trackedClan.name) ?? `#${input.clanTag}`,
      rosterMembers,
      rosterComplete,
      currentWarIdentity: verifiedCurrentWarIdentity,
      phaseTiming: verifiedCurrentWarIdentity
        ? buildPhaseTimingLineSource({
            roundState: String(verifiedCurrentWarIdentity.state ?? "").trim(),
            startTime: verifiedCurrentWarIdentity.startTime ?? null,
            endTime: verifiedCurrentWarIdentity.endTime ?? null,
          })
        : null,
    },
  };
}

async function loadCwlBaseSwapRoster(input: {
  clanTag: string;
  season: string;
}): Promise<BaseSwapRosterResolutionResult> {
  const trackedClan = await prisma.cwlTrackedClan.findFirst({
    where: {
      season: input.season,
      tag: { equals: `#${input.clanTag}`, mode: "insensitive" },
    },
    select: { tag: true, name: true },
  });
  if (!trackedClan) {
    return {
      ok: false,
      error: `Clan ${formatClanTagForDisplay(input.clanTag)} is not in current-season tracked CWL clans.`,
    };
  }

  const [currentRound, currentPreparation] = await Promise.all([
    cwlStateService.getCurrentRoundForClan({
      clanTag: input.clanTag,
      season: input.season,
    }),
    cwlStateService.getCurrentPreparationSnapshotForClan({
      clanTag: input.clanTag,
      season: input.season,
    }),
  ]);

  const activeLineup =
    currentPreparation?.members?.length && currentPreparation.members.length > 0
      ? {
          clanName: currentPreparation.clanName,
          roundState: currentPreparation.roundState,
          startTime: currentPreparation.startTime,
          endTime: currentPreparation.endTime,
          members: currentPreparation.members,
          identity: {
            season: currentPreparation.season,
            roundDay: currentPreparation.roundDay,
            roundState: currentPreparation.roundState,
            source: "preparation_snapshot" as const,
            opponentTag: currentPreparation.opponentTag ?? null,
            startTime: currentPreparation.startTime ?? null,
            sourceUpdatedAt: currentPreparation.sourceUpdatedAt ?? null,
          },
        }
      : !currentPreparation && currentRound?.members?.length && currentRound.members.length > 0
        ? {
            clanName: currentRound.clanName,
            roundState: currentRound.roundState,
            startTime: currentRound.startTime,
            endTime: currentRound.endTime,
            members: currentRound.members,
            identity: {
              season: currentRound.season,
              roundDay: currentRound.roundDay,
              roundState: currentRound.roundState,
              source: "current_round" as const,
              opponentTag: currentRound.opponentTag ?? null,
              startTime: currentRound.startTime ?? null,
              sourceUpdatedAt: currentRound.sourceUpdatedAt ?? null,
            },
          }
        : null;

  if (!activeLineup) {
    return {
      ok: false,
      error: "No active CWL lineup found for this tracked CWL clan.",
    };
  }

  const lineupMembers = activeLineup.members
    .map((member) => {
      const playerTag = normalizeClanTag(member.playerTag);
      if (!playerTag) return null;
      return {
        mapPosition: member.mapPosition,
        playerTag,
        playerName: normalizeDisplayName(member.playerName) ?? "Unknown",
        townhallLevel: toPositiveIntegerOrNull(member.townHall),
        discordUserId: null as string | null,
      };
    })
    .filter((member): member is NonNullable<typeof member> => member !== null);
  const partition = partitionCwlLineupByMapPosition(lineupMembers);

  const links = await listPlayerLinksForClanMembers({
    memberTagsInOrder: [
      ...partition.positioned.map((member) => member.playerTag),
      ...partition.unpositioned.map((member) => member.playerTag),
    ],
  });
  const linkByTag = new Map(
    links.map((link) => [normalizeClanTag(link.playerTag), link]),
  );
  const withLink = <T extends { playerTag: string }>(member: T): T & {
    discordUserId: string | null;
  } => ({
    ...member,
    discordUserId: linkByTag.get(member.playerTag)?.discordUserId ?? null,
  });
  const linkedRosterMembers = partition.positioned.map(withLink);
  const linkedUnpositioned = partition.unpositioned.map(withLink);

  return {
    ok: true,
    roster: {
      clanKind: "CWL",
      clanTag: input.clanTag,
      clanName:
        normalizeDisplayName(activeLineup.clanName) ??
        normalizeDisplayName(trackedClan.name) ??
        formatClanTagForDisplay(input.clanTag),
      rosterMembers: linkedRosterMembers,
      unpositionedMembers: linkedUnpositioned,
      cwlLineup: activeLineup.identity,
      currentWarIdentity: null,
      phaseTiming: buildPhaseTimingLineSource({
        roundState: activeLineup.roundState,
        startTime: activeLineup.startTime,
        endTime: activeLineup.endTime,
      }),
    },
  };
}

function buildBaseSwapClanChoices(input: {
  fwaRows: Awaited<ReturnType<typeof listFwaTrackedClansForDisplay>>;
  cwlRows: Awaited<ReturnType<typeof listCwlTrackedClansForSeason>>;
  season: string;
  query: string;
}): BaseSwapClanAutocompleteChoice[] {
  const query = String(input.query ?? "").trim().toLowerCase();
  const fwaTagSet = new Set(
    input.fwaRows
      .map((row) => normalizeClanTag(row.tag))
      .filter((tag): tag is string => Boolean(tag)),
  );
  const cwlTagSet = new Set(
    input.cwlRows
      .map((row) => normalizeClanTag(row.tag))
      .filter((tag): tag is string => Boolean(tag)),
  );

  const buildFwaChoices = input.fwaRows
    .map((row) => {
      const clanTag = normalizeClanTag(row.tag);
      if (!clanTag) return null;
      const label = buildBaseSwapAutocompleteLabel({
        clanKind: "FWA",
        clanTag,
        clanName: row.name,
        season: input.season,
        isAmbiguous: cwlTagSet.has(clanTag),
      });
      const value = buildBaseSwapAutocompleteValue({
        clanKind: "FWA",
        clanTag,
      });
      return { name: label, value };
    })
    .filter((choice): choice is BaseSwapClanAutocompleteChoice => Boolean(choice))
    .filter(
      (choice) =>
        !query ||
        choice.name.toLowerCase().includes(query) ||
        choice.value.toLowerCase().includes(query),
    );

  const buildCwlChoices = input.cwlRows
    .map((row) => {
      const clanTag = normalizeClanTag(row.tag);
      if (!clanTag) return null;
      const label = buildBaseSwapAutocompleteLabel({
        clanKind: "CWL",
        clanTag,
        clanName: row.name,
        season: input.season,
        isAmbiguous: fwaTagSet.has(clanTag),
      });
      const value = buildBaseSwapAutocompleteValue({
        clanKind: "CWL",
        clanTag,
      });
      return { name: label, value };
    })
    .filter((choice): choice is BaseSwapClanAutocompleteChoice => Boolean(choice))
    .filter(
      (choice) =>
        !query ||
        choice.name.toLowerCase().includes(query) ||
        choice.value.toLowerCase().includes(query),
    );

  const choices: BaseSwapClanAutocompleteChoice[] = [];
  let fwaIndex = 0;
  let cwlIndex = 0;
  while (
    choices.length < 25 &&
    (fwaIndex < buildFwaChoices.length || cwlIndex < buildCwlChoices.length)
  ) {
    if (fwaIndex < buildFwaChoices.length) {
      choices.push(buildFwaChoices[fwaIndex++]!);
      if (choices.length >= 25) break;
    }
    if (cwlIndex < buildCwlChoices.length) {
      choices.push(buildCwlChoices[cwlIndex++]!);
    }
  }
  return choices.slice(0, 25);
}

/** Purpose: list base-swap clan autocomplete choices across tracked FWA clans and current-season CWL clans. */
export async function buildBaseSwapClanAutocompleteChoices(input?: {
  query?: string;
  season?: string;
}): Promise<BaseSwapClanAutocompleteChoice[]> {
  const season = input?.season ?? resolveCurrentCwlSeasonKey();
  const [fwaRows, cwlRows] = await Promise.all([
    listFwaTrackedClansForDisplay(),
    listCwlTrackedClansForSeason({ season }),
  ]);
  return buildBaseSwapClanChoices({
    fwaRows,
    cwlRows,
    season,
    query: input?.query ?? "",
  });
}

/** Purpose: resolve one tracked FWA or CWL base-swap roster boundary into a roster and phase timing source. */
export async function resolveBaseSwapRosterForClan(input: {
  clanRef: string;
  guildId: string | null;
  /** Needed only for FWA rosters; CWL rosters resolve from persisted lineup state. */
  cocService?: CoCService;
  season?: string;
}): Promise<BaseSwapRosterResolutionResult> {
  const parsed = normalizeBaseSwapClanReference(input.clanRef);
  if (!parsed) {
    return {
      ok: false,
      error: "Please provide a valid `clan` tag.",
    };
  }

  const season = input.season ?? resolveCurrentCwlSeasonKey();
  if (parsed.clanKind === "FWA") {
    if (!input.guildId) {
      return {
        ok: false,
        error: "This command can only be used in a server channel.",
      };
    }
    const result = await loadFwaBaseSwapRoster({
      clanTag: parsed.clanTag,
      guildId: input.guildId,
      cocService: input.cocService ?? new CoCService(),
    });
    return result;
  }

  if (parsed.clanKind === "CWL") {
    const result = await loadCwlBaseSwapRoster({
      clanTag: parsed.clanTag,
      season,
    });
    return result;
  }

  const [fwaClan, cwlClan] = await Promise.all([
    prisma.trackedClan.findFirst({
      where: {
        OR: [
          { tag: { equals: `#${parsed.clanTag}`, mode: "insensitive" } },
          { tag: { equals: parsed.clanTag, mode: "insensitive" } },
        ],
      },
      select: { tag: true },
    }),
    prisma.cwlTrackedClan.findFirst({
      where: {
        season,
        tag: { equals: `#${parsed.clanTag}`, mode: "insensitive" },
      },
      select: { tag: true },
    }),
  ]);

  const fwaFound = Boolean(fwaClan);
  const cwlFound = Boolean(cwlClan);
  if (fwaFound && cwlFound) {
    return {
      ok: false,
      error:
        `Clan ${formatClanTagForDisplay(parsed.clanTag)} exists in both FWA and current-season CWL tracked clans. ` +
        "Use the autocomplete entry with the source label you want.",
    };
  }
  if (fwaFound) {
    if (!input.guildId) {
      return {
        ok: false,
        error: "This command can only be used in a server channel.",
      };
    }
    const result = await loadFwaBaseSwapRoster({
      clanTag: parsed.clanTag,
      guildId: input.guildId,
      cocService: input.cocService ?? new CoCService(),
    });
    return result;
  }
  if (cwlFound) {
    const result = await loadCwlBaseSwapRoster({
      clanTag: parsed.clanTag,
      season,
    });
    return result;
  }

  return {
    ok: false,
    error: `Clan ${formatClanTagForDisplay(parsed.clanTag)} is not in tracked FWA or current-season CWL clans.`,
  };
}
