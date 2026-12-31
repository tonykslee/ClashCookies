import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { CoCService } from "./CoCService";
import { normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import { dozzleLog } from "../helper/dozzleLogger";
import { todoSnapshotService } from "./TodoSnapshotService";
import {
  AUTHORITATIVE_LIVE_PLAYER_CURRENT_SOURCES,
  PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
  isAuthoritativeLivePlayerCurrentSource,
  isPlayerCurrentStaleForSignup,
} from "./PlayerCurrentFreshness";
import { isCoCQueueSkippedError } from "./CoCRequestQueueService";
import { mapWithConcurrency } from "./fwa-feeds/concurrency";
import {
  isKnownHomeVillageLeagueName,
  resolveHomeVillageLeagueObservation,
  type HomeVillageLeagueSource,
} from "./HomeVillageLeagueTaxonomy";

export {
  PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
  isAuthoritativeLivePlayerCurrentSource,
} from "./PlayerCurrentFreshness";

export type PlayerCurrentResolutionField =
  | "playerName"
  | "townHall"
  | "currentClanTag"
  | "currentClanName"
  | "trophies"
  | "builderTrophies"
  | "warStars"
  | "expLevel"
  | "role"
  | "leagueName"
  | "currentWeight";

export type PlayerCurrentResolutionSource =
  | "player_current"
  | "fwa_player_catalog"
  | "todo_snapshot"
  | "live_refresh"
  | "activity_observe"
  | "accounts-refresh"
  | "missing";

export type PlayerCurrentRefreshPolicy = "missing_only" | "missing_or_stale";

export type PlayerCurrentLike = {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
  currentClanTag: string | null;
  currentClanName: string | null;
  trophies: number | null;
  builderTrophies: number | null;
  warStars: number | null;
  expLevel: number | null;
  role: string | null;
  leagueName: string | null;
  currentWeight: number | null;
  currentWeightSource: string | null;
  currentWeightMeasuredAt: Date | null;
  achievementsJson: Prisma.JsonValue | null;
  lastSeenAt: Date | null;
  lastFetchedAt: Date | null;
  lastSource: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  source: PlayerCurrentResolutionSource;
  liveRefreshInvoked: boolean;
  /** In-memory tracked-clan overlays can retain a persisted value while the live league field is absent. */
  leagueObservationUncertain?: boolean;
};

/** Purpose: identify league evidence safe for both autorole grants and removals. */
export function isLeagueObservationSafeForAutorole(
  record: PlayerCurrentLike | null | undefined,
  now = new Date(),
): boolean {
  if (!record || !isKnownHomeVillageLeagueName(record.leagueName) || record.leagueObservationUncertain) {
    return false;
  }

  // In-memory tracked-clan overlays are scoped to the current live refresh.
  if (record.source === "live_refresh") {
    return true;
  }

  return Boolean(
    isAuthoritativeLivePlayerCurrentSource(record.lastSource) &&
      !isPlayerCurrentStaleForSignup(record, now, PLAYER_CURRENT_SIGNUP_MAX_AGE_MS),
  );
}

type PlayerCurrentRow = {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
  currentClanTag: string | null;
  currentClanName: string | null;
  trophies: number | null;
  builderTrophies: number | null;
  warStars: number | null;
  expLevel: number | null;
  role: string | null;
  leagueName: string | null;
  currentWeight: number | null;
  currentWeightSource: string | null;
  currentWeightMeasuredAt: Date | null;
  achievementsJson: Prisma.JsonValue | null;
  lastSeenAt: Date | null;
  lastFetchedAt: Date | null;
  lastSource: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type FwaPlayerCatalogRow = {
  playerTag: string;
  latestName: string;
  latestTownHall: number | null;
  latestKnownWeight: number | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastSyncedAt: Date;
};

type TodoSnapshotRow = {
  playerTag: string;
  playerName: string;
  townHall: number | null;
  clanTag: string | null;
  clanName: string | null;
  updatedAt: Date;
  lastUpdatedAt?: Date | null;
};

const DEFAULT_REQUIRE_FIELDS: PlayerCurrentResolutionField[] = ["townHall"];

function normalizeText(input: unknown): string | null {
  const normalized = String(input ?? "").replace(/\s+/g, " ").trim();
  return normalized ? normalized : null;
}

function normalizeNumber(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) ? parsed : null;
}

function createMissingPlayerCurrent(input: { playerTag: string }): PlayerCurrentLike {
  return {
    playerTag: input.playerTag,
    playerName: null,
    townHall: null,
    currentClanTag: null,
    currentClanName: null,
    trophies: null,
    builderTrophies: null,
    warStars: null,
    expLevel: null,
    role: null,
    leagueName: null,
    currentWeight: null,
    currentWeightSource: null,
    currentWeightMeasuredAt: null,
    achievementsJson: null,
    lastSeenAt: null,
    lastFetchedAt: null,
    lastSource: null,
    createdAt: null,
    updatedAt: null,
    source: "missing",
    liveRefreshInvoked: false,
  };
}

function toPlayerCurrentLike(row: PlayerCurrentRow): PlayerCurrentLike {
  return {
    playerTag: row.playerTag,
    playerName: row.playerName,
    townHall: row.townHall,
    currentClanTag: row.currentClanTag,
    currentClanName: row.currentClanName,
    trophies: row.trophies,
    builderTrophies: row.builderTrophies,
    warStars: row.warStars,
    expLevel: row.expLevel,
    role: row.role,
    leagueName: row.leagueName,
    currentWeight: row.currentWeight,
    currentWeightSource: row.currentWeightSource,
    currentWeightMeasuredAt: row.currentWeightMeasuredAt,
    achievementsJson: row.achievementsJson,
    lastSeenAt: row.lastSeenAt,
    lastFetchedAt: row.lastFetchedAt,
    lastSource: row.lastSource,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    source: "player_current",
    liveRefreshInvoked: false,
  };
}

function applyMissingFields(
  target: PlayerCurrentLike,
  source: Partial<PlayerCurrentLike>,
  sourceLabel: PlayerCurrentResolutionSource,
): void {
  const playerName = source.playerName ?? null;
  const townHall = source.townHall ?? null;
  const currentClanTag = source.currentClanTag ?? null;
  const currentClanName = source.currentClanName ?? null;
  const trophies = source.trophies ?? null;
  const builderTrophies = source.builderTrophies ?? null;
  const warStars = source.warStars ?? null;
  const expLevel = source.expLevel ?? null;
  const role = source.role ?? null;
  const leagueName = source.leagueName ?? null;
  const currentWeight = source.currentWeight ?? null;
  const currentWeightSource = source.currentWeightSource ?? null;
  const currentWeightMeasuredAt = source.currentWeightMeasuredAt ?? null;
  const achievementsJson = source.achievementsJson ?? null;
  const lastSeenAt = source.lastSeenAt ?? null;
  const lastFetchedAt = source.lastFetchedAt ?? null;
  const lastSource = source.lastSource ?? null;

  if (target.playerName === null && playerName !== null) target.playerName = playerName;
  if (target.townHall === null && townHall !== null) target.townHall = townHall;
  if (target.currentClanTag === null && currentClanTag !== null) target.currentClanTag = currentClanTag;
  if (target.currentClanName === null && currentClanName !== null) target.currentClanName = currentClanName;
  if (target.trophies === null && trophies !== null) target.trophies = trophies;
  if (target.builderTrophies === null && builderTrophies !== null) target.builderTrophies = builderTrophies;
  if (target.warStars === null && warStars !== null) target.warStars = warStars;
  if (target.expLevel === null && expLevel !== null) target.expLevel = expLevel;
  if (target.role === null && role !== null) target.role = role;
  if (target.leagueName === null && leagueName !== null) target.leagueName = leagueName;
  // Weight, source and time are one observation and move together, only when this fallback supplies
  // the weight. A retained weight may be legacy defer residue, so it never inherits provenance.
  if (target.currentWeight === null && currentWeight !== null) {
    target.currentWeight = currentWeight;
    target.currentWeightSource = currentWeightSource;
    target.currentWeightMeasuredAt = currentWeightMeasuredAt;
  }
  if (target.achievementsJson === null && achievementsJson !== null) target.achievementsJson = achievementsJson;
  if (target.lastSeenAt === null && lastSeenAt !== null) target.lastSeenAt = lastSeenAt;
  // lastFetchedAt is the timestamp for an authoritative live PlayerCurrent
  // observation. Never let a catalog or Todo fallback timestamp inherit that
  // provenance when hydrating a partially populated live row.
  if (
    target.lastFetchedAt === null &&
    lastFetchedAt !== null &&
    !isAuthoritativeLivePlayerCurrentSource(target.lastSource)
  ) target.lastFetchedAt = lastFetchedAt;
  if (target.lastSource === null && lastSource !== null) target.lastSource = lastSource;
  if (target.source === "missing" && sourceLabel !== "missing") {
    target.source = sourceLabel;
  }
}

function applyLivePlayer(target: PlayerCurrentLike, livePlayer: any, now: Date): void {
  target.playerName = normalizeText(livePlayer?.name ?? null) ?? target.playerName;
  const liveTownHall = normalizeNumber(livePlayer?.townHallLevel ?? livePlayer?.townHall ?? null);
  if (liveTownHall !== null) {
    target.townHall = liveTownHall;
  }

  const clanTag = normalizeClanTag(String(livePlayer?.clan?.tag ?? ""));
  const sameClan = Boolean(clanTag) && clanTag === normalizeClanTag(target.currentClanTag ?? "");
  target.currentClanTag = clanTag || null;
  target.currentClanName = clanTag ? normalizeText(livePlayer?.clan?.name ?? null) : null;
  target.trophies = normalizeNumber(livePlayer?.trophies ?? null) ?? target.trophies;
  target.builderTrophies = normalizeNumber(livePlayer?.builderBaseTrophies ?? livePlayer?.versusTrophies ?? null) ?? target.builderTrophies;
  target.warStars = normalizeNumber(livePlayer?.warStars ?? null) ?? target.warStars;
  target.expLevel = normalizeNumber(livePlayer?.expLevel ?? null) ?? target.expLevel;
  // A role belongs to one clan: it cannot survive a departure or a move.
  target.role = clanTag
    ? normalizeText(livePlayer?.role ?? null) ?? (sameClan ? target.role : null)
    : null;
  const leagueObservation = resolveHomeVillageLeagueObservation(livePlayer);
  // A successful live response with no recognized league is an UNKNOWN
  // observation; retaining an older league would authorize stale role removal.
  target.leagueName = leagueObservation.contradictory ? null : leagueObservation.leagueName;
  target.leagueObservationUncertain = leagueObservation.leagueName === null || leagueObservation.contradictory;
  target.achievementsJson = Array.isArray(livePlayer?.achievements) ? (livePlayer.achievements as Prisma.JsonValue) : target.achievementsJson;
  target.lastSeenAt = now;
  target.lastFetchedAt = now;
  target.lastSource = "live_refresh";
  target.source = "live_refresh";
  target.liveRefreshInvoked = true;
}

function isFieldMissing(record: PlayerCurrentLike, field: PlayerCurrentResolutionField): boolean {
  switch (field) {
    case "playerName":
      return record.playerName === null;
    case "townHall":
      return record.townHall === null;
    case "currentClanTag":
      return record.currentClanTag === null;
    case "currentClanName":
      return record.currentClanName === null;
    case "trophies":
      return record.trophies === null;
    case "builderTrophies":
      return record.builderTrophies === null;
    case "warStars":
      return record.warStars === null;
    case "expLevel":
      return record.expLevel === null;
    case "role":
      return record.role === null;
    case "leagueName":
      return record.leagueName === null;
    case "currentWeight":
      return record.currentWeight === null;
    default:
      return true;
  }
}

function hasUsefulPersistableData(record: PlayerCurrentLike): boolean {
  return [
    record.playerName,
    record.townHall,
    record.currentClanTag,
    record.currentClanName,
    record.trophies,
    record.builderTrophies,
    record.warStars,
    record.expLevel,
    record.role,
    record.leagueName,
    record.currentWeight,
    record.currentWeightSource,
    record.currentWeightMeasuredAt,
    record.achievementsJson,
    record.lastSeenAt,
    record.lastFetchedAt,
    record.lastSource,
  ].some((value) => value !== null && value !== undefined && value !== "");
}

function buildPersistData(record: PlayerCurrentLike): {
  playerTag: string;
  playerName: string | null;
  townHall: number | null;
  currentClanTag: string | null;
  currentClanName: string | null;
  trophies: number | null;
  builderTrophies: number | null;
  warStars: number | null;
  expLevel: number | null;
  role: string | null;
  leagueName: string | null;
  currentWeight: number | null;
  currentWeightSource: string | null;
  currentWeightMeasuredAt: Date | null;
  achievementsJson?: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
  lastSeenAt: Date | null;
  lastFetchedAt: Date | null;
  lastSource: string | null;
} {
  return {
    playerTag: record.playerTag,
    playerName: record.playerName,
    townHall: record.townHall,
    currentClanTag: record.currentClanTag,
    currentClanName: record.currentClanName,
    trophies: record.trophies,
    builderTrophies: record.builderTrophies,
    warStars: record.warStars,
    expLevel: record.expLevel,
    role: record.role,
    leagueName: record.leagueName,
    currentWeight: record.currentWeight,
    currentWeightSource: record.currentWeightSource,
    currentWeightMeasuredAt: record.currentWeightMeasuredAt,
    achievementsJson: record.achievementsJson === null ? undefined : (record.achievementsJson as Prisma.InputJsonValue),
    lastSeenAt: record.lastSeenAt,
    lastFetchedAt: record.lastFetchedAt,
    lastSource: record.lastSource,
  };
}

/**
 * Purpose: persist one PlayerCurrent record without letting it replace a newer live observation.
 * Live records replace non-live rows and live rows that are not newer; fallback-derived records
 * never replace a live row they did not read. Returns false when a protected row was kept.
 *
 * The comparison and the write are one UPDATE statement, so PostgreSQL re-checks it against the
 * latest committed row. A missing row is inserted without erroring on conflict; losing that insert
 * means another writer created the row, so the comparison runs once more against their row.
 */
async function writePlayerCurrentUnlessSuperseded(
  data: ReturnType<typeof buildPersistData>,
  preserveWeightFields = false,
): Promise<boolean> {
  const { playerTag, currentWeight, currentWeightSource, currentWeightMeasuredAt, ...profileUpdateData } = data;
  const updateData = preserveWeightFields
    ? profileUpdateData
    : { ...profileUpdateData, currentWeight, currentWeightSource, currentWeightMeasuredAt };
  const replaceable: Prisma.PlayerCurrentWhereInput[] = [
    { lastSource: null },
    { lastSource: { notIn: AUTHORITATIVE_LIVE_PLAYER_CURRENT_SOURCES } },
  ];
  if (isAuthoritativeLivePlayerCurrentSource(data.lastSource) && data.lastFetchedAt) {
    replaceable.push({ lastFetchedAt: null }, { lastFetchedAt: { lte: data.lastFetchedAt } });
  }
  const updateIfReplaceable = async (): Promise<boolean> =>
    (
      await prisma.playerCurrent.updateMany({
        where: { playerTag, OR: replaceable },
        data: updateData,
      })
    ).count > 0;

  if (await updateIfReplaceable()) return true;
  const inserted = await prisma.playerCurrent.createMany({
    data: [data],
    skipDuplicates: true,
  });
  if (inserted.count > 0) return true;
  if (await updateIfReplaceable()) return true;
  dozzleLog.debug(`[player-current] event=superseded_write_skipped player=${playerTag}`);
  return false;
}

function normalizeFields(input: string[]): string[] {
  return [...new Set(input.map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
}

function shouldLiveRefreshForRequiredFields(input: {
  currentRecord: PlayerCurrentLike | null | undefined;
  resolvedRecord: PlayerCurrentLike;
  requireFields: PlayerCurrentResolutionField[];
  refreshPolicy: PlayerCurrentRefreshPolicy;
  now: Date;
  maxAcceptedAgeMs: number;
}): boolean {
  const hasMissingRequiredField = input.requireFields.some((field) => isFieldMissing(input.resolvedRecord, field));
  if (hasMissingRequiredField) {
    return true;
  }
  if (input.refreshPolicy !== "missing_or_stale") {
    return false;
  }
  return isPlayerCurrentStaleForSignup(input.currentRecord, input.now, input.maxAcceptedAgeMs);
}

export class PlayerCurrentService {
  async listPlayerCurrentByTags(tags: string[]): Promise<Map<string, PlayerCurrentLike>> {
    const normalizedTags = normalizeFields(tags);
    if (normalizedTags.length <= 0) {
      return new Map();
    }

    const rows = await prisma.playerCurrent.findMany({
      where: {
        playerTag: { in: normalizedTags },
      },
      select: {
        playerTag: true,
        playerName: true,
        townHall: true,
        currentClanTag: true,
        currentClanName: true,
        trophies: true,
        builderTrophies: true,
        warStars: true,
        expLevel: true,
        role: true,
        leagueName: true,
        currentWeight: true,
        currentWeightSource: true,
        currentWeightMeasuredAt: true,
        achievementsJson: true,
        lastSeenAt: true,
        lastFetchedAt: true,
        lastSource: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const result = new Map<string, PlayerCurrentLike>();
    for (const row of rows) {
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) continue;
      result.set(playerTag, toPlayerCurrentLike(row as PlayerCurrentRow));
    }
    return result;
  }

  async hydrateMissingCurrentPlayersForTags(input: {
    playerTags: string[];
    cocService?: CoCService | null;
    requireFields?: PlayerCurrentResolutionField[];
  }): Promise<Map<string, PlayerCurrentLike>> {
    return this.resolveCurrentPlayersForTags(input);
  }

  async resolveCurrentPlayersForTags(input: {
    playerTags: string[];
    cocService?: CoCService | null;
    requireFields?: PlayerCurrentResolutionField[];
    refreshPolicy?: PlayerCurrentRefreshPolicy;
    maxAcceptedAgeMs?: number;
  }): Promise<Map<string, PlayerCurrentLike>> {
    const normalizedTags = normalizeFields(input.playerTags);
    if (normalizedTags.length <= 0) {
      return new Map();
    }

    const requireFields = input.requireFields && input.requireFields.length > 0 ? [...new Set(input.requireFields)] : DEFAULT_REQUIRE_FIELDS;
    const refreshPolicy: PlayerCurrentRefreshPolicy = input.refreshPolicy ?? "missing_only";
    const maxAcceptedAgeMs = Math.max(1, Math.trunc(Number(input.maxAcceptedAgeMs ?? PLAYER_CURRENT_SIGNUP_MAX_AGE_MS) || PLAYER_CURRENT_SIGNUP_MAX_AGE_MS));
    const now = new Date();

    const [playerCurrentRows, fwaRows, snapshotRows] = await Promise.all([
      this.listPlayerCurrentByTags(normalizedTags),
      prisma.fwaPlayerCatalog.findMany({
        where: { playerTag: { in: normalizedTags } },
        select: {
          playerTag: true,
          latestName: true,
          latestTownHall: true,
          latestKnownWeight: true,
          firstSeenAt: true,
          lastSeenAt: true,
          lastSyncedAt: true,
        },
      }),
      todoSnapshotService.listSnapshotsByPlayerTags({
        playerTags: normalizedTags,
      }),
    ]);

    const fwaByTag = new Map<string, FwaPlayerCatalogRow>();
    for (const row of fwaRows) {
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) continue;
      fwaByTag.set(playerTag, {
        playerTag,
        latestName: normalizeText(row.latestName) ?? row.latestName,
        latestTownHall: normalizeNumber(row.latestTownHall),
        latestKnownWeight: normalizeNumber(row.latestKnownWeight),
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        lastSyncedAt: row.lastSyncedAt,
      });
    }

    const snapshotByTag = new Map<string, TodoSnapshotRow>();
    for (const row of snapshotRows as Array<{ playerTag: string; playerName: string; townHall?: unknown; clanTag?: string | null; clanName?: string | null; updatedAt?: Date; lastUpdatedAt?: Date | null }>) {
      const playerTag = normalizePlayerTag(row.playerTag);
      if (!playerTag) continue;
      snapshotByTag.set(playerTag, {
        playerTag,
        playerName: normalizeText(row.playerName) ?? row.playerName,
        townHall: normalizeNumber(row.townHall ?? null),
        clanTag: normalizeClanTag(String(row.clanTag ?? "")) || null,
        clanName: normalizeText(row.clanName ?? null),
        updatedAt: row.updatedAt ?? new Date(),
        lastUpdatedAt: row.lastUpdatedAt ?? row.updatedAt ?? null,
      });
    }

    const resolved = new Map<string, PlayerCurrentLike>();
    for (const playerTag of normalizedTags) {
      const current = playerCurrentRows.get(playerTag) ?? null;
      const state = current ? { ...current } : createMissingPlayerCurrent({ playerTag });
      // A live observation owns membership: a null clan means "clanless", not "missing".
      const hasLiveMembership = Boolean(
        current?.lastFetchedAt && isAuthoritativeLivePlayerCurrentSource(current.lastSource),
      );
      if (hasLiveMembership && !state.currentClanTag) {
        state.currentClanName = null;
        state.role = null;
      }
      const fwa = fwaByTag.get(playerTag) ?? null;
      if (fwa) {
        applyMissingFields(
          state,
          {
            playerName: fwa.latestName,
            townHall: fwa.latestTownHall,
            currentWeight: fwa.latestKnownWeight,
            currentWeightSource: fwa.latestKnownWeight !== null ? "FWA" : null,
            currentWeightMeasuredAt: fwa.lastSyncedAt,
            lastSeenAt: fwa.lastSeenAt,
            lastFetchedAt: fwa.lastSyncedAt,
            lastSource: "fwa_player_catalog",
          },
          "fwa_player_catalog",
        );
      }
      const snapshot = snapshotByTag.get(playerTag) ?? null;
      if (snapshot) {
        applyMissingFields(
          state,
          {
            playerName: snapshot.playerName,
            townHall: snapshot.townHall,
            currentClanTag: hasLiveMembership ? null : snapshot.clanTag,
            currentClanName: hasLiveMembership ? null : snapshot.clanName,
            lastSeenAt: snapshot.updatedAt,
            lastFetchedAt: snapshot.lastUpdatedAt ?? snapshot.updatedAt,
            lastSource: "todo_snapshot",
          },
          "todo_snapshot",
        );
      }
      resolved.set(playerTag, state);
    }

    const liveCandidates = normalizedTags.filter((playerTag) =>
      shouldLiveRefreshForRequiredFields({
        currentRecord: playerCurrentRows.get(playerTag) ?? null,
        resolvedRecord: resolved.get(playerTag) ?? createMissingPlayerCurrent({ playerTag }),
        requireFields,
        refreshPolicy,
        now,
        maxAcceptedAgeMs,
      }),
    );

    const cocService = input.cocService ?? null;
    if (cocService && typeof cocService.getPlayerRaw === "function" && liveCandidates.length > 0) {
      const liveRows = await Promise.all(
        liveCandidates.map(async (playerTag) => {
          const livePlayer = await cocService.getPlayerRaw(playerTag).catch(() => null);
          // Each response is dated on arrival, not when the slowest one in the batch finishes.
          return [playerTag, livePlayer, new Date()] as const;
        }),
      );
      for (const [playerTag, livePlayer, receivedAt] of liveRows) {
        if (!livePlayer) continue;
        const state = resolved.get(playerTag) ?? createMissingPlayerCurrent({ playerTag });
        applyLivePlayer(state, livePlayer, receivedAt);
        resolved.set(playerTag, state);
      }
    }

    const persistableRows: Array<ReturnType<typeof buildPersistData>> = [];
    for (const playerTag of normalizedTags) {
      const state = resolved.get(playerTag) ?? createMissingPlayerCurrent({ playerTag });
      resolved.set(playerTag, state);

      if (hasUsefulPersistableData(state)) {
        persistableRows.push(buildPersistData(state));
      }
    }

    if (persistableRows.length > 0) {
      const supersededTags: string[] = [];
      await Promise.all(
        persistableRows.map(async (data) => {
          if (!(await writePlayerCurrentUnlessSuperseded(data))) {
            supersededTags.push(data.playerTag);
          }
        }),
      );
      if (supersededTags.length > 0) {
        const newerRows = await this.listPlayerCurrentByTags(supersededTags);
        for (const [playerTag, row] of newerRows) {
          resolved.set(playerTag, row);
        }
      }
    }

    return resolved;
  }

  /**
   * Purpose: profile-only create data for a live player. Weight fields are always null, so the
   * result may only be used to INSERT a missing row (skipDuplicates); it can never overwrite a
   * weight that another writer has changed since the caller last read the row.
   */
  buildProfileOnlyInsert(input: { playerTag: string; livePlayer: unknown; now?: Date }) {
    const playerTag = normalizePlayerTag(input.playerTag);
    const state = createMissingPlayerCurrent({ playerTag });
    applyLivePlayer(state, input.livePlayer, input.now ?? new Date());
    state.lastSource = "live_refresh";
    return {
      ...buildPersistData(state),
      currentWeight: null,
      currentWeightSource: null,
      currentWeightMeasuredAt: null,
    };
  }

  async upsertPlayerCurrentFromLivePlayer(input: {
    playerTag: string;
    livePlayer: unknown;
    existing?: PlayerCurrentLike | null;
    source?: PlayerCurrentResolutionSource;
    now?: Date;
  }): Promise<PlayerCurrentLike | null> {
    const playerTag = normalizePlayerTag(input.playerTag);
    if (!playerTag || !input.livePlayer) {
      return null;
    }

    const state = input.existing ? { ...input.existing } : createMissingPlayerCurrent({ playerTag });
    applyLivePlayer(state, input.livePlayer, input.now ?? new Date());
    const source = input.source ?? "live_refresh";
    state.lastSource = source;
    if (!(await writePlayerCurrentUnlessSuperseded(buildPersistData(state), true))) {
      return (await this.listPlayerCurrentByTags([playerTag])).get(playerTag) ?? null;
    }
    return {
      ...state,
      source,
      liveRefreshInvoked: true,
    };
  }

  async refreshCurrentPlayersFromLiveTags(input: {
    playerTags: string[];
    cocService?: Pick<CoCService, "getPlayerRaw"> | null;
    concurrency?: number;
    source?: PlayerCurrentResolutionSource;
    now?: Date;
  }): Promise<{
    playerCount: number;
    successCount: number;
    /** Every tag without a successful refresh, including deferred ones. */
    failedPlayerTags: string[];
    /** Subset of failedPlayerTags the CoC queue skipped before any request was sent. */
    deferredPlayerTags: string[];
    /** Subset of failedPlayerTags the API does not know; absent when there are none. */
    notFoundPlayerTags?: string[];
  }> {
    const normalizedTags = normalizeFields(input.playerTags);
    if (normalizedTags.length === 0) {
      return {
        playerCount: 0,
        successCount: 0,
        failedPlayerTags: [],
        deferredPlayerTags: [],
      };
    }

    const cocService = input.cocService ?? null;
    const getPlayerRaw =
      cocService && typeof cocService.getPlayerRaw === "function"
        ? cocService.getPlayerRaw.bind(cocService)
        : null;
    if (!getPlayerRaw) {
      return {
        playerCount: normalizedTags.length,
        successCount: 0,
        failedPlayerTags: normalizedTags,
        deferredPlayerTags: [],
      };
    }

    const concurrency = Math.max(1, Math.trunc(input.concurrency ?? 4));
    const existingByTag = await this.listPlayerCurrentByTags(normalizedTags);
    const deferredPlayerTags: string[] = [];
    const notFoundPlayerTags: string[] = [];
    const leagueSourceCounts: Record<HomeVillageLeagueSource, number> = {
      leagueTier: 0,
      league: 0,
      missing: 0,
    };
    const outcomes = await mapWithConcurrency(normalizedTags, concurrency, async (playerTag) => {
      try {
        const livePlayer = await getPlayerRaw(playerTag);
        if (!livePlayer) {
          leagueSourceCounts.missing += 1;
          notFoundPlayerTags.push(playerTag);
          return { playerTag, success: false } as const;
        }
        const leagueObservation = resolveHomeVillageLeagueObservation(livePlayer);
        leagueSourceCounts[leagueObservation.source] += 1;
        await this.upsertPlayerCurrentFromLivePlayer({
          playerTag,
          livePlayer,
          existing: existingByTag.get(playerTag) ?? null,
          source: input.source ?? "live_refresh",
          // Without a caller-supplied time, date each observation by its own response.
          now: input.now ?? new Date(),
        });
        return { playerTag, success: true } as const;
      } catch (error) {
        if (isCoCQueueSkippedError(error)) {
          deferredPlayerTags.push(playerTag);
          return { playerTag, success: false } as const;
        }
        console.warn(
          `[player-current] refresh_current_players_from_live_tags tag=${playerTag} error=${String(
            (error as { message?: unknown })?.message ?? error,
          ).slice(0, 200)}`,
        );
        return { playerTag, success: false } as const;
      }
    });

    const failedPlayerTags = outcomes
      .filter((row) => !row.success)
      .map((row) => row.playerTag);
    dozzleLog.debug(
      `[player-current] event=live_refresh_summary source=${input.source ?? "live_refresh"} requested_count=${normalizedTags.length} success_count=${normalizedTags.length - failedPlayerTags.length} failed_count=${failedPlayerTags.length - deferredPlayerTags.length} deferred_count=${deferredPlayerTags.length} league_source_leagueTier=${leagueSourceCounts.leagueTier} league_source_legacyLeague=${leagueSourceCounts.league} league_source_missing=${leagueSourceCounts.missing}`,
    );
    return {
      playerCount: normalizedTags.length,
      successCount: normalizedTags.length - failedPlayerTags.length,
      failedPlayerTags,
      deferredPlayerTags,
      ...(notFoundPlayerTags.length > 0 ? { notFoundPlayerTags } : {}),
    };
  }

  isPlayerCurrentStaleForSignup(record: PlayerCurrentLike | null | undefined, now = new Date(), maxAcceptedAgeMs = PLAYER_CURRENT_SIGNUP_MAX_AGE_MS): boolean {
    return isPlayerCurrentStaleForSignup(record, now, maxAcceptedAgeMs);
  }
}

/** Purpose: provide one singleton current-player resolver for roster signup paths. */
export const playerCurrentService = new PlayerCurrentService();
