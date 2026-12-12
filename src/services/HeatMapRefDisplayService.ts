import type { HeatMapRef } from "@prisma/client";
import { prisma } from "../prisma";
import { NATIVE_REFERENCE_ESTIMATE_REASON_CODE } from "../helper/nativeHeatMapRefBands";
import { normalizeFwaTag } from "./fwa-feeds/normalize";
import {
  buildHeatMapRefRebuildRows,
  getHeatMapRefSeedRowCountsByBandKey,
  type HeatMapRefBandDefinition,
  type HeatMapRefBucketCounts,
  type HeatMapRefRebuildSourceRoster,
} from "../helper/heatMapRefRebuild";
import {
  buildHeatMapRefCopyText,
  buildHeatMapRefDisplayRows,
} from "../helper/heatMapRefDisplay";
import { getHeatMapRefBandKey } from "../helper/compoHeatMap";
import {
  type HeatMapRefHistoricalReferenceAvailability,
  type HeatMapRefReferenceAvailability,
} from "../helper/heatMapRefAvailability";
import { resolveHeatMapRefReference } from "../helper/heatMapRefResolver";
import {
  isNativeReferenceExpired,
  nativeReferenceAgeDays,
  NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS,
} from "../helper/nativeHeatMapRefExpiry";
import {
  summarizeNativeReferenceCoverage,
  type NativeRegenMode,
  type NativeRegenStatus,
} from "../helper/nativeHeatMapRefLifecycle";
import { NativeHeatMapRefRegenerationService } from "./NativeHeatMapRefRegenerationService";
import { NativeHeatMapReferencePublicationService, type NativeHeatMapReferenceRead } from "./NativeHeatMapReferencePublicationService";
import { getCompoProfileReferenceDisplayColumns, resolveNativeProvisionalCompositionProfile } from "../helper/compoCalculationProfile";
import { COMPO_WEIGHT_SCHEME_REGISTRY, deriveNativeBucketRegistry, type CompoReferenceColumnLike } from "../helper/compoWeightScheme";

export type HeatMapRefDisplayReferenceStatus =
  | "validated"
  | "historical"
  | "blocked"
  | "unavailable";

export type HeatMapRefDisplayReferenceState = {
  status: HeatMapRefDisplayReferenceStatus;
  sourceVersion: string | null;
  notice: string;
};

type NativeReferenceDisplay = {
  rows: string[][];
  copyText: string;
};

function formatNativeBandLabel(band: { weightMinInclusive: number; weightMaxInclusive: number }): string {
  return `${band.weightMinInclusive.toLocaleString("en-US")} - ${band.weightMaxInclusive.toLocaleString("en-US")}`;
}

function findNativeGenerationScheme(native: NativeHeatMapReferenceRead) {
  return COMPO_WEIGHT_SCHEME_REGISTRY.find(
    (scheme) => scheme.schemeId === native.weightScheme?.schemeId && scheme.version === native.weightScheme?.version,
  ) ?? null;
}

/** Build one compact native table; native metadata is rendered in the message notice instead. */
function buildNativeReferenceDisplay(native: NativeHeatMapReferenceRead): NativeReferenceDisplay {
  if (native.status !== "CURRENT") return { rows: [], copyText: "" };
  // Display is historical readability: columns come from the generation's own scheme, never the active one.
  const scheme = findNativeGenerationScheme(native);
  if (!scheme) return { rows: [], copyText: "" };
  const profile = resolveNativeProvisionalCompositionProfile(scheme);
  const columns: readonly CompoReferenceColumnLike[] = profile
    ? getCompoProfileReferenceDisplayColumns(profile)
    : deriveNativeBucketRegistry(scheme).map((bucket) => ({ id: bucket.id, label: bucket.id, referenceBucketIds: [bucket.id] }));
  const rows: string[][] = [
    ["Band", ...columns.map((column) => column.label), "Clans"],
  ];
  const copyRows: string[][] = [
    ["WeightMin", "WeightMax", ...columns.map((column) => column.label), "# Clans", "Evidence"],
  ];
  for (const [bandOrdinal, band] of native.bands.entries()) {
    const targets = native.targets.filter((target) => target.bandOrdinal === bandOrdinal);
    const byBucket = new Map(targets.map((target) => [target.bucketId, target]));
    // Estimated bands (adjacent-band interpolation) keep their numbers but are visibly marked, never shown as direct evidence.
    const estimated = isNativeBandEstimated(targets);
    const counts = columns.map((column) => {
      const columnTargets = column.referenceBucketIds.map((bucketId) => byBucket.get(bucketId));
      return columnTargets.length > 0 && columnTargets.every(
        (target) => target?.status === "SUPPORTED" && target.targetCount !== null,
      )
        ? `${estimated ? "~" : ""}${columnTargets.reduce((sum, target) => sum + (target?.targetCount ?? 0), 0)}`
        : "?";
    });
    const qualifyingClanCounts = targets
      .map((target) => target.qualifyingClanCount)
      .filter((value) => Number.isSafeInteger(value) && value >= 0);
    const qualifyingClanCount = qualifyingClanCounts.length > 0 && qualifyingClanCounts.every((value) => value === qualifyingClanCounts[0])
      ? `${qualifyingClanCounts[0]}`
      : "?";
    const bandLabel = formatNativeBandLabel(band);
    rows.push([bandLabel, ...counts, estimated ? `${qualifyingClanCount} est` : qualifyingClanCount]);
    copyRows.push([
      `${band.weightMinInclusive}`,
      `${band.weightMaxInclusive}`,
      ...counts.map((count) => count.replace(/^~/, "")),
      qualifyingClanCount,
      // UNKNOWN: some target of the band is unavailable ("?"); never labelled DIRECT.
      counts.includes("?") ? "UNKNOWN" : estimated ? "ESTIMATED" : "DIRECT",
    ]);
  }
  return {
    rows,
    copyText: copyRows.map((row) => row.join(",")).join("\n"),
  };
}

function isNativeBandEstimated(targets: readonly { reasonCode: string | null }[]): boolean {
  return targets.some((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE);
}

type NativeRegenDisplayStatus = { mode: NativeRegenMode; lastStatus: NativeRegenStatus | null };

const NATIVE_REGEN_STATUS_LABELS: Record<NativeRegenStatus, string> = {
  running: "in progress",
  retry: "waiting to retry",
  approved: "approved for re-check",
  refresh: "waiting to re-check",
  published: "published",
  evaluated: "passed, not published",
  held: "held for review",
  rejected: "rejected",
  failed: "failed",
};

/** Lifecycle wording carries no sync time, cycle identity or reason detail. */
function formatNativeRegenStatus(regen: NativeRegenDisplayStatus): string {
  if (regen.mode === "disabled") return "automatic rebuild off";
  const mode = regen.mode === "publish" ? "on" : "evaluate-only";
  return `automatic rebuild ${mode}${regen.lastStatus ? ` (last check ${NATIVE_REGEN_STATUS_LABELS[regen.lastStatus]})` : ""}`;
}

/** Whole calendar days only: a finer age would reveal when the sync-driven rebuild ran. */
function formatNativeReferenceAge(native: NativeHeatMapReferenceRead, now: Date): string {
  const producedAt = native.evaluationAt ?? native.createdAt;
  const days = nativeReferenceAgeDays(producedAt, now);
  if (days === null) return "age unknown";
  const age = days === 0 ? "age under 1 day" : `age ${days} day${days === 1 ? "" : "s"}`;
  return isNativeReferenceExpired(producedAt, now)
    ? `${age} · EXPIRED (over ${NATIVE_REFERENCE_PROVISIONAL_MAX_AGE_DAYS} days, provisional), historical only`
    : age;
}

function buildNativeReferenceNotice(
  native: NativeHeatMapReferenceRead,
  now: Date = new Date(),
  regen: NativeRegenDisplayStatus = { mode: "disabled", lastStatus: null },
): string {
  const usableBands = native.bands.map((_, bandOrdinal) => {
    const targets = native.targets.filter((target) => target.bandOrdinal === bandOrdinal);
    return targets.length > 0 && targets.every((target) => target.status === "SUPPORTED" && target.targetCount !== null)
      ? { estimated: isNativeBandEstimated(targets) }
      : null;
  });
  const estimatedBandCount = usableBands.filter((band) => band?.estimated).length;
  const directBandCount = usableBands.filter((band) => band && !band.estimated).length;
  const supportedBandCount = estimatedBandCount > 0
    ? `${directBandCount} direct + ${estimatedBandCount} estimated`
    : `${directBandCount}`;
  const fence = native.fenceToken === null ? "unknown" : native.fenceToken.toString();
  const coverage = summarizeNativeReferenceCoverage(native);
  const lifecycle = `${formatNativeReferenceAge(native, now)} · clans in usable bands ${coverage.clansInSupportedBands}/${coverage.qualifiedClans} qualified · ${formatNativeRegenStatus(regen)}`;
  return `Reference: provisional native · generation ${native.generationId ?? "unknown"} · fence ${fence} · supported bands ${supportedBandCount}/${native.bands.length} · ${native.profileVersion} · ${native.policyVersion} · sample threshold ≥${native.sampleThreshold ?? "?"} · ${lifecycle} · informational only; legacy Match% is not shown.`;
}

type HeatMapRefSourceMember = {
  clanTag: string;
  playerTag: string;
  position: number | null;
  townHall: number | null;
  weight: number | null;
  sourceSyncedAt: Date;
};

type HeatMapRefMatchStatsRow = {
  clanTag: string;
  matchRate: number;
  evaluatedWarCount: number;
};

type HeatMapRefBandMatchRateStats = {
  matchRate: number | null;
  evaluatedWarCount: number;
};

function buildSourceRosters(members: readonly HeatMapRefSourceMember[]): HeatMapRefRebuildSourceRoster[] {
  const byClanTag = new Map<string, HeatMapRefRebuildSourceRoster>();
  for (const member of members) {
    const clanTag = normalizeFwaTag(member.clanTag);
    if (!clanTag) continue;
    const current = byClanTag.get(clanTag) ?? {
      clanTag,
      members: [],
    };
    current.members.push({
      clanTag,
      playerTag: member.playerTag,
      position: member.position,
      townHall: member.townHall,
      weight: member.weight,
      sourceSyncedAt: member.sourceSyncedAt,
    });
    byClanTag.set(clanTag, current);
  }
  return [...byClanTag.values()].sort((left, right) => left.clanTag.localeCompare(right.clanTag));
}

function buildSeedRowsByBandKey(heatMapRefs: readonly HeatMapRef[]): ReadonlyMap<string, HeatMapRefBucketCounts> {
  return getHeatMapRefSeedRowCountsByBandKey(
    heatMapRefs.map((row) => ({
      weightMinInclusive: row.weightMinInclusive,
      weightMaxInclusive: row.weightMaxInclusive,
    })),
    heatMapRefs.map((row) => ({
      th18Count: row.th18Count,
      th17Count: row.th17Count,
      th16Count: row.th16Count,
      th15Count: row.th15Count,
      th14Count: row.th14Count,
      th13Count: row.th13Count,
      th12Count: row.th12Count,
      th11Count: row.th11Count,
      th10OrLowerCount: row.th10OrLowerCount,
    })),
  );
}

function formatMatchPercent(matchRate: number, evaluatedWarCount: number): string {
  if (!Number.isFinite(matchRate) || evaluatedWarCount <= 0) {
    return "0%";
  }
  return `${(matchRate * 100).toFixed(2)}%`;
}

function readUniformSourceVersion(heatMapRefs: readonly HeatMapRef[]): string | null {
  const versions = [...new Set(
    heatMapRefs
      .map((row) => row.sourceVersion?.trim() ?? "")
      .filter(Boolean),
  )];
  return versions.length === 1 ? versions[0]! : null;
}

function buildReferenceState(input: {
  heatMapRefs: readonly HeatMapRef[];
  availability: HeatMapRefReferenceAvailability;
  historicalAvailability: HeatMapRefHistoricalReferenceAvailability;
}): HeatMapRefDisplayReferenceState {
  if (input.availability.status === "validated") {
    const sourceVersion = readUniformSourceVersion(input.heatMapRefs);
    return {
      status: "validated",
      sourceVersion,
      notice: `Reference: validated current${sourceVersion ? ` · version ${sourceVersion}` : " · version unavailable"}.`,
    };
  }

  if (input.historicalAvailability.status === "verified") {
    const currentState = input.availability.status === "retained_unverified"
      ? `current validation blocked (${input.availability.blockReasonCode ?? "bounded_reason_unavailable"})`
      : "current validation unavailable";
    return {
      status: "historical",
      sourceVersion: input.historicalAvailability.sourceVersion,
      notice: `Reference: verified historical legacy-v1 baseline · version ${input.historicalAvailability.sourceVersion ?? "unavailable"} · informational only · ${currentState}.`,
    };
  }

  if (input.availability.status === "retained_unverified") {
    const sourceVersion = readUniformSourceVersion(input.heatMapRefs);
    return {
      status: "blocked",
      sourceVersion,
      notice: `Reference: blocked · retained version ${sourceVersion ?? "unavailable"} (unverified) · current validation unavailable (${input.availability.blockReasonCode ?? "bounded_reason_unavailable"}); retained rows are informational only.`,
    };
  }

  const sourceVersion = readUniformSourceVersion(input.heatMapRefs);
  const warning = input.availability.warning ?? "current validation unavailable";
  const boundedWarning = warning.includes("in progress")
    ? "validation pending"
    : warning.includes("malformed")
      ? "validation provenance malformed or unavailable"
      : warning.includes("could not be read")
        ? "validation provenance could not be read"
        : "validation provenance unavailable";
  return {
    status: "unavailable",
    sourceVersion,
    notice: `Reference: unavailable · retained version ${sourceVersion ?? "unavailable"} (unverified) · ${boundedWarning}; retained rows are informational only.`,
  };
}

function formatDataDate(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : null;
}

/** Purpose: state when the persisted reference data was produced, without implying freshness. */
function buildDataDateSuffix(input: {
  heatMapRefs: readonly HeatMapRef[];
  nativeReference: NativeHeatMapReferenceRead;
}): string {
  if (input.nativeReference.status === "CURRENT") {
    const date = formatDataDate(input.nativeReference.evaluationAt ?? input.nativeReference.createdAt);
    return date ? ` Data as of ${date} (UTC).` : " Data date unavailable.";
  }
  const times = input.heatMapRefs
    .map((row) => row.refreshedAt)
    .filter((value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()))
    .map((value) => value.getTime());
  const date = times.length > 0 ? formatDataDate(new Date(Math.max(...times))) : null;
  return date ? ` Data as of ${date} (UTC).` : " Data date unavailable.";
}

export const HEATMAPREF_MATCH_PERCENT_NOTE =
  "Match% is each band's observed past match rate, weighted by evaluated wars. It describes history; it is not a prediction or a target.";

/** Purpose: build the copyable HeatMapRef table display from persisted current-state rows. */
export class HeatMapRefDisplayService {
  /** Purpose: compute display rows and copy text without mutating HeatMapRef state. */
  async readHeatMapRefDisplayTable(input?: { guildId?: string | null }): Promise<{
    rows: string[][];
    copyText: string;
    availability: HeatMapRefReferenceAvailability;
    historicalAvailability: HeatMapRefHistoricalReferenceAvailability;
    referenceState: HeatMapRefDisplayReferenceState;
    nativeReference: NativeHeatMapReferenceRead;
  }> {
    const reference = await resolveHeatMapRefReference({ guildId: input?.guildId });
    const referenceState = buildReferenceState({
      heatMapRefs: reference.heatMapRefs,
      availability: reference.availability,
      historicalAvailability: reference.historicalAvailability,
    });
    const [display, availability, nativeReference, regen] = await Promise.all([
      this.buildDisplayData(reference.heatMapRefs),
      Promise.resolve(reference.availability),
      this.readNativeReference(),
      this.readNativeRegenStatus(),
    ]);
    const nativeDisplay = buildNativeReferenceDisplay(nativeReference);
    return {
      rows: nativeDisplay.rows.length > 0 ? nativeDisplay.rows : display.rows,
      copyText: nativeDisplay.rows.length > 0 ? nativeDisplay.copyText : display.copyText,
      availability,
      historicalAvailability: reference.historicalAvailability,
      referenceState: {
        ...referenceState,
        notice: `${nativeReference.status === "CURRENT"
          ? buildNativeReferenceNotice(nativeReference, new Date(), regen)
          : `${referenceState.notice} ${HEATMAPREF_MATCH_PERCENT_NOTE}${regen.mode === "disabled" ? "" : ` Native ${formatNativeRegenStatus(regen)}.`}`}${buildDataDateSuffix({ heatMapRefs: reference.heatMapRefs, nativeReference })}`,
      },
      nativeReference,
    };
  }

  private async readNativeRegenStatus(): Promise<NativeRegenDisplayStatus> {
    try {
      const { mode, state } = await new NativeHeatMapRefRegenerationService().readStatus();
      return { mode, lastStatus: state?.status ?? null };
    } catch {
      return { mode: "disabled", lastStatus: null };
    }
  }

  private async readNativeReference(): Promise<NativeHeatMapReferenceRead> {
    const db = prisma as typeof prisma & { nativeHeatMapReferenceHead?: unknown };
    if (!db.nativeHeatMapReferenceHead) {
      return { status: "UNKNOWN", informationalOnly: true, reason: "native_publication_tables_unavailable", generationId: null, fenceToken: null, profileVersion: "native-reference-v2", policyVersion: "native-provisional-v1", sampleThreshold: null, evaluationAt: null, createdAt: null, targets: [], bands: [] };
    }
    try {
      const read = await new NativeHeatMapReferencePublicationService(prisma).readCurrent();
      // A CURRENT generation whose scheme cannot be resolved is not displayable: UNKNOWN, never guessed.
      return read.status === "CURRENT" && !findNativeGenerationScheme(read)
        ? { ...read, status: "UNKNOWN", reason: "native_generation_weight_scheme_unknown", targets: [], bands: [] }
        : read;
    } catch {
      return { status: "UNKNOWN", informationalOnly: true, reason: "native_reference_read_failed", generationId: null, fenceToken: null, profileVersion: "native-reference-v2", policyVersion: "native-provisional-v1", sampleThreshold: null, evaluationAt: null, createdAt: null, targets: [], bands: [] };
    }
  }

  private async buildDisplayData(heatMapRefs: readonly HeatMapRef[]): Promise<{
    rows: string[][];
    copyText: string;
  }> {
    if (heatMapRefs.length === 0) {
      return {
        rows: buildHeatMapRefDisplayRows({ heatMapRefs }),
        copyText: buildHeatMapRefCopyText({ heatMapRefs }),
      };
    }

    const matchRateStatsByBandKey = await this.buildMatchRateStatsByBandKey(heatMapRefs);
    const matchPercentByBandKey = new Map<string, string>(
      [...matchRateStatsByBandKey.entries()].map(([bandKey, stats]) => [
        bandKey,
        formatMatchPercent(stats.matchRate ?? 0, stats.evaluatedWarCount),
      ]),
    );

    return {
      rows: buildHeatMapRefDisplayRows({
        heatMapRefs,
        matchPercentByBandKey,
      }),
      copyText: buildHeatMapRefCopyText({
        heatMapRefs,
        matchPercentByBandKey,
      }),
    };
  }

  private async buildMatchRateStatsByBandKey(
    heatMapRefs: readonly HeatMapRef[],
  ): Promise<ReadonlyMap<string, HeatMapRefBandMatchRateStats>> {
    if (heatMapRefs.length === 0) {
      return new Map();
    }

    const clanTagRows = await prisma.fwaClanCatalog.findMany({
      orderBy: { clanTag: "asc" },
      select: { clanTag: true },
    });
    const clanTags = [...new Set(clanTagRows.map((row) => normalizeFwaTag(row.clanTag)).filter(Boolean))];
    const members = clanTags.length > 0
      ? await prisma.fwaWarMemberCurrent.findMany({
          where: { clanTag: { in: clanTags } },
          orderBy: [{ clanTag: "asc" }, { position: "asc" }, { playerTag: "asc" }],
          select: {
            clanTag: true,
            playerTag: true,
            position: true,
            townHall: true,
            weight: true,
            sourceSyncedAt: true,
          },
        })
      : [];

    const sourceRosters = buildSourceRosters(members);
    const seedBands: HeatMapRefBandDefinition[] = heatMapRefs.map((row) => ({
      weightMinInclusive: row.weightMinInclusive,
      weightMaxInclusive: row.weightMaxInclusive,
    }));
    const seedRowsByBandKey = buildSeedRowsByBandKey(heatMapRefs);
    const rebuilt = buildHeatMapRefRebuildRows({
      sourceRosters,
      seedBands,
      seedRowsByBandKey,
      now: new Date(),
    });

    const contributingTagsByBandKey = new Map<string, string[]>();
    for (const roster of rebuilt.qualifyingRosters) {
      const key = getHeatMapRefBandKey(roster.band);
      const current = contributingTagsByBandKey.get(key) ?? [];
      current.push(normalizeFwaTag(roster.clanTag));
      contributingTagsByBandKey.set(key, current);
    }
    for (const [key, tags] of contributingTagsByBandKey.entries()) {
      const uniqueSorted = [...new Set(tags.filter(Boolean))].sort((left, right) => left.localeCompare(right));
      contributingTagsByBandKey.set(key, uniqueSorted);
    }

    const contributingTags = [...new Set([...contributingTagsByBandKey.values()].flat())];
    const statsRows = contributingTags.length > 0
      ? await prisma.fwaClanMatchStatsCurrent.findMany({
          where: { clanTag: { in: contributingTags } },
          orderBy: { clanTag: "asc" },
          select: {
            clanTag: true,
            matchRate: true,
            evaluatedWarCount: true,
          },
        })
      : [];
    const statsByClanTag = new Map<string, HeatMapRefMatchStatsRow>(
      statsRows.map((row) => [
        normalizeFwaTag(row.clanTag),
        {
          clanTag: normalizeFwaTag(row.clanTag),
          matchRate: row.matchRate,
          evaluatedWarCount: row.evaluatedWarCount,
        },
      ]),
    );

    const matchRateByBandKey = new Map<string, HeatMapRefBandMatchRateStats>();
    for (const heatMapRef of heatMapRefs) {
      const bandKey = getHeatMapRefBandKey(heatMapRef);
      const contributors = contributingTagsByBandKey.get(bandKey) ?? [];
      let weightedSum = 0;
      let denominator = 0;
      for (const clanTag of contributors) {
        const stats = statsByClanTag.get(clanTag);
        if (!stats || stats.evaluatedWarCount <= 0) {
          continue;
        }
        weightedSum += stats.matchRate * stats.evaluatedWarCount;
        denominator += stats.evaluatedWarCount;
      }
      matchRateByBandKey.set(
        bandKey,
        denominator > 0
          ? { matchRate: weightedSum / denominator, evaluatedWarCount: denominator }
          : { matchRate: null, evaluatedWarCount: 0 },
      );
    }
    return matchRateByBandKey;
  }
}

export const buildNativeReferenceDisplayForTest = buildNativeReferenceDisplay;
export const buildNativeReferenceNoticeForTest = buildNativeReferenceNotice;
