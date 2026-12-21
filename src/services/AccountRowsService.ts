import { prisma } from "../prisma";
import { resolveDbcPlayerWeight } from "../helper/effectiveWeightResolution";
import { dozzleLog } from "../helper/dozzleLogger";
import {
  isAuthoritativeLivePlayerCurrentSource,
  isPlayerCurrentStaleForSignup,
} from "./PlayerCurrentFreshness";
import { isKnownHomeVillageLeagueName } from "./HomeVillageLeagueTaxonomy";
import { playerCurrentService } from "./PlayerCurrentService";
import { listOpenDeferredWeightRowsByClanAndPlayerTags, listRetiredDeferredWeightsByGuildAndPlayerTags } from "./WeightInputDefermentService";
import { normalizeClashTagInput } from "../helper/clashTag";
import {
  isWeightResolutionShadowEnabled,
  summarizeWeightResolutionShadowTraces,
  traceWeightResolutionShadow,
  type WeightResolutionShadowTrace,
} from "./WeightResolutionShadowTracer";

export type AccountRow = {
  tag: string;
  name: string;
  townHall: number | null;
  weight: number | null;
  weightSource:
    | "FwaClanMemberCurrent"
    | "FwaClanMemberOffClan"
    | "FwaPlayerCatalog"
    | "PlayerCurrent"
    | "ExternalPlayerWeightCurrent"
    | "WeightInputDeferment"
    | null;
  clanTag: string | null;
  clanName: string | null;
  clanRole: "leader" | "coleader" | null;
  clanState: "known" | "no_clan" | "unknown";
  isTrackedFwaClan: boolean;
  trackedClanSortOrder: number | null;
  competitive: {
    status: "current" | "stale" | "unavailable";
    leagueName: string | null;
    trophies: number | null;
    observedAt: Date | null;
  };
  observedAt?: {
    townHall: Date | null;
    clan: Date | null;
    weight: Date | null;
  };
};

type PlayerCurrentSnapshot = Awaited<
  ReturnType<typeof playerCurrentService.listPlayerCurrentByTags>
> extends Map<string, infer T>
  ? T
  : never;

type FwaClanMemberCurrentRow = {
  playerTag: string;
  clanTag: string;
  townHall: number | null;
  weight: number | null;
  sourceSyncedAt: Date;
};

type FwaPlayerCatalogRow = {
  playerTag: string;
  latestTownHall: number | null;
  latestKnownWeight: number | null;
  lastSyncedAt: Date;
};

type ExternalPlayerWeightCurrentRow = {
  playerTag: string;
  weight: number | null;
  measuredAt: Date;
  source: string;
};

type AccountWeightContext = {
  tag: string;
  playerCurrent: PlayerCurrentSnapshot | null;
  fallback: { clanTag: string | null; clanName: string | null; name: string | null } | null;
  linkedName: string | null;
  clanTag: string | null;
  weightResolutionClanTag: string | null;
  clanName: string | null;
  clanState: "known" | "no_clan" | "unknown";
  clanObservedAt: Date | null;
  preferredMemberRow: FwaClanMemberCurrentRow | null;
  fwaCatalogRow: FwaPlayerCatalogRow | null;
  playerCurrentWeight: number | null;
  externalWeightRow: ExternalPlayerWeightCurrentRow | undefined;
  isTrackedFwaClan: boolean;
  trackedClanSortOrder: number | null;
};

function normalizeTag(input: string): string {
  return normalizeClashTagInput(input);
}

function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeClanMemberRole(input: unknown): "leader" | "coleader" | null {
  const normalized = String(input ?? "").trim().toLowerCase();
  if (normalized === "leader") return "leader";
  if (normalized === "coleader") return "coleader";
  return null;
}

function normalizePositiveInteger(input: unknown): number | null {
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveCompetitiveAccountData(
  current: PlayerCurrentSnapshot | null,
  now = new Date(),
): AccountRow["competitive"] {
  const observedAt = current?.lastFetchedAt ?? null;
  if (
    !current ||
    !isAuthoritativeLivePlayerCurrentSource(current.lastSource) ||
    !(observedAt instanceof Date) ||
    !Number.isFinite(observedAt.getTime()) ||
    observedAt.getTime() > now.getTime()
  ) {
    return { status: "unavailable", leagueName: null, trophies: null, observedAt: null };
  }
  const rawLeague = sanitizeDisplayText(current.leagueName);
  const leagueName = rawLeague && isKnownHomeVillageLeagueName(rawLeague) ? rawLeague : null;
  const trophies = Number.isInteger(current.trophies) && Number(current.trophies) >= 0
    ? Number(current.trophies)
    : null;
  return {
    status: isPlayerCurrentStaleForSignup(current, now) ? "stale" : "current",
    leagueName,
    trophies,
    observedAt,
  };
}

function pickPreferredFwaMemberRow(
  rows: FwaClanMemberCurrentRow[],
): FwaClanMemberCurrentRow | null {
  if (rows.length === 0) return null;
  return [...rows].sort((a, b) => {
    const leftSyncedAt = a.sourceSyncedAt.getTime();
    const rightSyncedAt = b.sourceSyncedAt.getTime();
    const leftTime = Number.isFinite(leftSyncedAt) ? leftSyncedAt : Number.NEGATIVE_INFINITY;
    const rightTime = Number.isFinite(rightSyncedAt) ? rightSyncedAt : Number.NEGATIVE_INFINITY;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return a.clanTag.localeCompare(b.clanTag, undefined, { sensitivity: "base" });
  })[0] ?? null;
}

function resolveAccountClanState(input: {
  playerCurrent: PlayerCurrentSnapshot | null;
  playerActivity: { clanTag: string | null; clanName: string | null } | null;
}): "known" | "no_clan" | "unknown" {
  const currentClanTag = sanitizeDisplayText(input.playerCurrent?.currentClanTag);
  const activityClanTag = sanitizeDisplayText(input.playerActivity?.clanTag);
  if (currentClanTag) return "known";
  if (isAuthoritativeLivePlayerCurrentSource(input.playerCurrent?.lastSource)) return "no_clan";
  if (activityClanTag) return "known";
  return "unknown";
}

function resolveDisplayedClanObservedAt(input: {
  clanState: "known" | "no_clan" | "unknown";
  preferredTrackedMemberRow: FwaClanMemberCurrentRow | null;
  playerCurrent: PlayerCurrentSnapshot | null;
}): Date | null {
  if (input.preferredTrackedMemberRow) return input.preferredTrackedMemberRow.sourceSyncedAt;
  if (
    input.clanState !== "unknown" &&
    isAuthoritativeLivePlayerCurrentSource(input.playerCurrent?.lastSource)
  ) {
    return input.playerCurrent?.lastFetchedAt ?? null;
  }
  // PlayerActivity has no membership-observation timestamp. Its lastSeenAt is
  // activity evidence, not proof of when the displayed clan was observed.
  return null;
}

/** Purpose: build consistent account rows from persisted player/clan state. */
export async function buildAccountsRows(input: {
  guildId: string;
  linkedNameByTag: Map<string, string>;
  tags: string[];
  includeObservations?: boolean;
}): Promise<AccountRow[]> {
  const shadowEnabled = isWeightResolutionShadowEnabled();
  const [playerCurrentByTag, activity, fwaMemberRows, fwaCatalogRows, externalWeightRows] =
    await Promise.all([
      playerCurrentService.listPlayerCurrentByTags(input.tags),
      prisma.playerActivity.findMany({
        where: { guildId: input.guildId, tag: { in: input.tags } },
        select: { tag: true, name: true, clanTag: true, clanName: true },
      }),
      prisma.fwaClanMemberCurrent.findMany({
        where: { playerTag: { in: input.tags } },
        select: {
          playerTag: true,
          clanTag: true,
          townHall: true,
          weight: true,
          sourceSyncedAt: true,
        },
      }),
      prisma.fwaPlayerCatalog.findMany({
        where: { playerTag: { in: input.tags } },
        select: {
          playerTag: true,
          latestTownHall: true,
          latestKnownWeight: true,
          lastSyncedAt: true,
        },
      }),
      prisma.externalPlayerWeightCurrent.findMany({
        where: { playerTag: { in: input.tags } },
        select: {
          playerTag: true,
          weight: true,
          measuredAt: true,
          source: true,
        },
      }),
    ]);

  const memberClanTags = [...new Set(
    (fwaMemberRows as FwaClanMemberCurrentRow[])
      .map((row) => normalizeTag(row.clanTag))
      .filter(Boolean),
  )];
  const clanWeightSubmitDateByTag = new Map<string, Date | null>();
  if (shadowEnabled && memberClanTags.length > 0) {
    try {
      const clanCatalogRows = await prisma.fwaClanCatalog.findMany({
        where: { clanTag: { in: memberClanTags } },
        select: { clanTag: true, weightSubmitDate: true },
      });
      for (const row of clanCatalogRows) {
        const clanTag = normalizeTag(row.clanTag);
        if (clanTag) clanWeightSubmitDateByTag.set(clanTag, row.weightSubmitDate ?? null);
      }
    } catch {
      // Shadow provenance is best-effort and must never affect the visible accounts result.
      dozzleLog.debug("[weight-resolver-shadow] event=source_time_lookup_unavailable");
    }
  }

  const activityByTag = new Map(activity.map((a) => [normalizeTag(a.tag), a]));
  const fwaMemberRowsByTag = new Map<string, FwaClanMemberCurrentRow[]>();
  for (const row of fwaMemberRows as FwaClanMemberCurrentRow[]) {
    const playerTag = normalizeTag(row.playerTag);
    if (!playerTag) continue;
    const bucket = fwaMemberRowsByTag.get(playerTag) ?? [];
    bucket.push({
      playerTag,
      clanTag: normalizeTag(row.clanTag),
      townHall: normalizePositiveInteger(row.townHall),
      weight: normalizePositiveInteger(row.weight),
      sourceSyncedAt: row.sourceSyncedAt,
    });
    fwaMemberRowsByTag.set(playerTag, bucket);
  }

  const fwaCatalogByTag = new Map<string, FwaPlayerCatalogRow>();
  for (const row of fwaCatalogRows as FwaPlayerCatalogRow[]) {
    const playerTag = normalizeTag(row.playerTag);
    if (!playerTag) continue;
    fwaCatalogByTag.set(playerTag, {
      playerTag,
      latestTownHall: normalizePositiveInteger(row.latestTownHall),
      latestKnownWeight: normalizePositiveInteger(row.latestKnownWeight),
      lastSyncedAt: row.lastSyncedAt,
    });
  }

  const externalWeightByTag = new Map<string, ExternalPlayerWeightCurrentRow>();
  for (const row of externalWeightRows as ExternalPlayerWeightCurrentRow[]) {
    const playerTag = normalizeTag(row.playerTag);
    if (!playerTag) continue;
    externalWeightByTag.set(playerTag, {
      playerTag,
      weight: normalizePositiveInteger(row.weight),
      measuredAt: row.measuredAt,
      source: sanitizeDisplayText(row.source) ?? "",
    });
  }

  const candidateClanTags = [
    ...new Set([
      ...input.tags
        .map((tag) => {
          const current = playerCurrentByTag.get(tag) ?? null;
          return current?.currentClanTag ? normalizeTag(current.currentClanTag) : "";
        })
        .filter(Boolean),
      ...activity
        .map((row) => (row.clanTag ? normalizeTag(row.clanTag) : ""))
        .filter(Boolean),
      ...fwaMemberRows
        .map((row) => (row.clanTag ? normalizeTag(row.clanTag) : ""))
        .filter(Boolean),
    ]),
  ];

  const trackedClanRows =
    candidateClanTags.length > 0
      ? await prisma.trackedClan.findMany({
          orderBy: { createdAt: "asc" },
          where: { tag: { in: candidateClanTags } },
          select: { tag: true, name: true },
        })
      : [];

  const trackedClanNameByTag = new Map(
    trackedClanRows.map((row) => [normalizeTag(row.tag), sanitizeDisplayText(row.name)] as const),
  );
  const trackedClanSortOrderByTag = new Map(
    trackedClanRows.map((row, index) => [normalizeTag(row.tag), index] as const),
  );

  const now = new Date();
  const contexts: AccountWeightContext[] = input.tags.map((tag) => {
    const playerCurrent = playerCurrentByTag.get(tag) ?? null;
    const fallback = activityByTag.get(tag) ?? null;
    const linkedName = input.linkedNameByTag.get(tag) ?? null;
    const currentClanTag = playerCurrent?.currentClanTag ? normalizeTag(playerCurrent.currentClanTag) : null;
    const fallbackClanTag = fallback?.clanTag ? normalizeTag(fallback.clanTag) : null;
    const currentClanName = sanitizeDisplayText(playerCurrent?.currentClanName);
    const fallbackClanName = sanitizeDisplayText(fallback?.clanName);
    const memberRows = fwaMemberRowsByTag.get(tag) ?? [];
    const preferredMemberRow = pickPreferredFwaMemberRow(memberRows);
    const trackedMemberRows = memberRows.filter((row) => trackedClanNameByTag.has(row.clanTag));
    const preferredTrackedMemberRow = pickPreferredFwaMemberRow(trackedMemberRows);
    const authoritativeLivePlayerCurrent = isAuthoritativeLivePlayerCurrentSource(playerCurrent?.lastSource);
    const freshAuthoritativeLivePlayerCurrent = Boolean(
      playerCurrent && authoritativeLivePlayerCurrent && !isPlayerCurrentStaleForSignup(playerCurrent, now),
    );
    const liveObservedAt = authoritativeLivePlayerCurrent ? playerCurrent?.lastFetchedAt : null;
    const freshMemberRow = preferredMemberRow && !isPlayerCurrentStaleForSignup(
      { lastFetchedAt: preferredMemberRow.sourceSyncedAt },
      now,
    )
      ? preferredMemberRow
      : null;
    const memberRowSupersedesLiveObservation = Boolean(
      freshMemberRow && (!liveObservedAt || freshMemberRow.sourceSyncedAt.getTime() > liveObservedAt.getTime()),
    );
    const clanTag = freshAuthoritativeLivePlayerCurrent
      ? currentClanTag
      : preferredTrackedMemberRow?.clanTag ?? currentClanTag ?? fallbackClanTag ?? null;
    const clanName = freshAuthoritativeLivePlayerCurrent
      ? (currentClanTag ? currentClanName : null)
      : preferredTrackedMemberRow
        ? trackedClanNameByTag.get(preferredTrackedMemberRow.clanTag) ?? null
        : currentClanName ?? fallbackClanName ?? (clanTag ? trackedClanNameByTag.get(clanTag) ?? null : null);
    const clanState = freshAuthoritativeLivePlayerCurrent
      ? (currentClanTag ? "known" : "no_clan")
      : memberRowSupersedesLiveObservation
        ? "known"
        : preferredTrackedMemberRow
          ? "known"
          : resolveAccountClanState({
              playerCurrent,
              playerActivity: fallback
                ? { clanTag: fallback.clanTag ?? null, clanName: fallback.clanName ?? null }
                : null,
            });
    const fwaCatalogRow = fwaCatalogByTag.get(tag) ?? null;
    const isTrackedFwaClan = Boolean(
      clanState === "known" && clanTag && trackedClanNameByTag.has(clanTag),
    );
    const trackedClanSortOrder =
      clanState === "known" && clanTag ? trackedClanSortOrderByTag.get(clanTag) ?? null : null;

    return {
      tag,
      playerCurrent,
      fallback: fallback
        ? {
            clanTag: fallback.clanTag ?? null,
            clanName: fallback.clanName ?? null,
            name: sanitizeDisplayText(fallback.name),
          }
        : null,
      linkedName,
      clanTag: clanState === "known" ? clanTag : null,
      // Keep FWA display grouping independent from the clan used to decide
      // whether a roster weight is current evidence for this player.
      weightResolutionClanTag: freshAuthoritativeLivePlayerCurrent
        ? currentClanTag
        : memberRowSupersedesLiveObservation
          ? freshMemberRow?.clanTag ?? null
          : authoritativeLivePlayerCurrent
            ? currentClanTag
            : null,
      clanName: clanState === "known" ? clanName : null,
      clanState,
      // PlayerCurrent can combine fields from different observations. Activity's
      // lastSeenAt describes activity, so neither supplies clan observation time.
      clanObservedAt: input.includeObservations ? resolveDisplayedClanObservedAt({
        clanState,
        preferredTrackedMemberRow: freshAuthoritativeLivePlayerCurrent ? null : preferredTrackedMemberRow,
        playerCurrent,
      }) : null,
      preferredMemberRow,
      fwaCatalogRow,
      playerCurrentWeight: normalizePositiveInteger(playerCurrent?.currentWeight),
      externalWeightRow: externalWeightByTag.get(tag),
      isTrackedFwaClan,
      trackedClanSortOrder,
    };
  });

  const [deferredWeightByClanAndPlayerTag, retiredDeferredByPlayerTag] = await Promise.all([listOpenDeferredWeightRowsByClanAndPlayerTags({
    guildId: input.guildId,
    clanPlayerTags: contexts.map((context) => ({
      clanTag: context.weightResolutionClanTag,
      playerTags: [context.tag],
    })),
  }), listRetiredDeferredWeightsByGuildAndPlayerTags({ guildId: input.guildId, playerTags: contexts.map((context) => context.tag) })]);

  const shadowTraces: WeightResolutionShadowTrace[] = [];
  const rows = contexts.map((context) => {
    const clanKey = context.weightResolutionClanTag ?? "";
    const deferRow = deferredWeightByClanAndPlayerTag.get(clanKey)?.get(context.tag) ?? null;
    const deferredWeight = normalizePositiveInteger(deferRow?.deferredWeight ?? null);
    const currentTownHall = normalizePositiveInteger(context.playerCurrent?.townHall);
    const townHall = currentTownHall ??
      context.preferredMemberRow?.townHall ??
      context.fwaCatalogRow?.latestTownHall ??
      null;
    const weight = resolveDbcPlayerWeight({
      guildId: input.guildId,
      clanTag: context.weightResolutionClanTag,
      fwaCandidates: [
        { source: "FwaClanMemberCurrent", weight: context.preferredMemberRow?.weight, observedAt: context.preferredMemberRow ? clanWeightSubmitDateByTag.get(context.preferredMemberRow.clanTag) ?? null : null, recordedAt: context.preferredMemberRow?.sourceSyncedAt, sourceContext: context.preferredMemberRow?.clanTag, provenance: "observed" },
        { source: "FwaPlayerCatalog", weight: context.fwaCatalogRow?.latestKnownWeight, recordedAt: context.fwaCatalogRow?.lastSyncedAt, provenance: "unknown" },
      ],
      deferments: deferRow && deferredWeight !== null ? [{ source: "WeightInputDeferment", weight: deferredWeight, recordedAt: deferRow.createdAt, provenance: "unknown", scopeKey: deferRow.scopeKey }] : [],
      external: context.externalWeightRow ? { source: "ExternalPlayerWeightCurrent", weight: context.externalWeightRow.weight, observedAt: context.externalWeightRow.measuredAt, sourceContext: context.externalWeightRow.source, provenance: "recorded" } : null,
      playerCurrent: { source: "PlayerCurrent", weight: context.playerCurrentWeight, recordedAt: context.playerCurrent?.currentWeightMeasuredAt, sourceContext: context.playerCurrent?.currentWeightSource ?? null, provenance: context.playerCurrent?.currentWeightSource ? "recorded" : "unknown" },
      legacyDeferWeights: retiredDeferredByPlayerTag.get(context.tag) ?? [],
    });
    if (shadowEnabled) {
      shadowTraces.push(traceWeightResolutionShadow({
        guildId: input.guildId,
        clanTag: context.weightResolutionClanTag,
        deferScopeKey: deferRow?.scopeKey ?? null,
        deferRecordedAt: deferRow?.createdAt ?? null,
        visibleWeight: weight.weight,
        visibleSource: weight.source,
        memberRowPresent: context.preferredMemberRow !== null,
        memberWeight: context.preferredMemberRow?.weight ?? null,
        memberClanWeightSubmitDate: context.preferredMemberRow
          ? clanWeightSubmitDateByTag.get(context.preferredMemberRow.clanTag) ?? null
          : null,
        memberIngestedAt: context.preferredMemberRow?.sourceSyncedAt ?? null,
        catalogWeight: context.fwaCatalogRow?.latestKnownWeight ?? null,
        catalogIngestedAt: context.fwaCatalogRow?.lastSyncedAt ?? null,
        deferredWeight,
        externalWeight: context.externalWeightRow?.weight ?? null,
        externalRecordedAt: context.externalWeightRow?.measuredAt ?? null,
        playerCurrentWeight: context.playerCurrentWeight,
        playerCurrentRecordedAt: context.playerCurrent?.currentWeightMeasuredAt ?? null,
      }));
    }

    const weightObservations: Partial<Record<NonNullable<AccountRow["weightSource"]>, Date | null>> = {
      // Catalog sync time records ingestion, not when the underlying weight was observed.
      FwaPlayerCatalog: null,
      ExternalPlayerWeightCurrent: context.externalWeightRow?.measuredAt,
    };
    const observedAt = input.includeObservations ? {
      townHall: currentTownHall !== null
        ? null
        : context.preferredMemberRow?.townHall != null
          ? context.preferredMemberRow.sourceSyncedAt
          : context.fwaCatalogRow?.lastSyncedAt ?? null,
      clan: context.clanObservedAt,
      // Clan roster refreshes can retain weight and PlayerCurrent hydrates its
      // weight and measurement time independently.
      weight: weight.source && weight.source !== "FwaTrackedClanWarRosterMemberCurrent" && weight.source !== "FwaClanMemberOffClan" ? weightObservations[weight.source] ?? null : null,
    } : undefined;

    return {
      tag: context.tag,
      name:
        sanitizeDisplayText(context.playerCurrent?.playerName) ??
        context.linkedName ??
        context.fallback?.name ??
        context.tag,
      townHall,
      weight: weight.weight,
      weightSource: weight.source === "FwaTrackedClanWarRosterMemberCurrent" ? null : weight.source,
      clanTag: context.clanState === "known" ? context.clanTag : null,
      clanName: context.clanState === "known" ? context.clanName : null,
      clanRole: normalizeClanMemberRole(context.playerCurrent?.role),
      clanState: context.clanState,
      isTrackedFwaClan: context.isTrackedFwaClan,
      trackedClanSortOrder: context.trackedClanSortOrder,
      competitive: resolveCompetitiveAccountData(context.playerCurrent),
      ...(observedAt ? { observedAt } : {}),
    };
  });
  if (shadowEnabled && shadowTraces.length > 0) {
    const summary = summarizeWeightResolutionShadowTraces(shadowTraces);
    const formatSources = (sources: Partial<Record<string, number>>) =>
      Object.entries(sources)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([source, count]) => `${source}:${count}`)
        .join(",") || "none";
    dozzleLog.debug(
      `[weight-resolver-shadow] accounts=${summary.accountCount} visible_sources=${formatSources(summary.visibleSourceCounts)} shadow_sources=${formatSources(summary.shadowSourceCounts)} value_differences=${summary.valueDifferences} source_differences=${summary.sourceDifferences} external_current_winner=${summary.externalWeightCurrentlyWinning} clan_scope_fwa_observation_time=${summary.clanScopedFwaObservationTimeKnown} missing_fwa_observation_time=${summary.missingFwaObservationTime} missing_deferment_observation_time=${summary.missingDefermentObservationTime} cache_provenance_unknown=${summary.cacheProvenanceUnknown}`,
    );
  }
  return rows;
}
