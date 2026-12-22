import { Prisma } from "@prisma/client";
import { summarizeCompoWeights, type CompoAdviceRoster, type CompoAdviceReference } from "../helper/compoAdviceRender";
import { isCompoReferenceBandSupported } from "../helper/compoAdviceComparison";
import { buildCompoActualCompletionInput } from "../helper/compoActualCompletionInput";
import {
  compoTypicalBucketWeights,
  createCompoRosterCompletionPlanner,
  type CompoCompletionInput,
  type CompoCompletionResult,
  type CompoRosterCompletionPlanner,
} from "../helper/compoRosterCompletion";
import { planCompoTargetBandSteps, type CompoTargetBandPlan } from "../helper/compoTargetBandPlan";
import {
  COMPO_ROSTER_SIZE,
  createCompoRosterScorer,
  type CompoReferenceBand,
  type CompoReferencePopulation,
  type CompoRosterScore,
  type CompoScoringMember,
} from "../helper/compoRosterScoring";
import {
  ACTIVE_COMPO_WEIGHT_SCHEME,
  getSchemeImpliedTownHall,
  type CompoWeightScheme,
} from "../helper/compoWeightScheme";
import { formatError } from "../helper/formatError";
import { logDozzle } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { normalizeTag } from "./war-events/core";
import {
  CompoActualStateService,
  loadCompoActualStateContext,
  type CompoActualStateClanContext,
  type CompoActualStateMemberContext,
} from "./CompoActualStateService";
import { CompoWarStateService } from "./CompoWarStateService";
import { loadCompoCwlReturners } from "./CompoCwlReturnerService";
import {
  CompoOperationalReferenceService,
  type CompoOperationalReference,
} from "./CompoOperationalReferenceService";
import { normalizeFwaTag } from "./fwa-feeds/normalize";

export type CompoAdviceMode = "actual" | "war";

export type CompoAdviceReadyResult = {
  kind: "ready";
  mode: CompoAdviceMode;
  trackedClanTags: string[];
  trackedClanChoices: Array<{ tag: string; name: string }>;
  clanTag: string;
  clanName: string;
  roster: CompoAdviceRoster;
  reference: CompoAdviceReference;
  /** ACTUAL with an eligible reference only. */
  completion: CompoCompletionResult | null;
  /** WAR with an eligible reference only: the persisted war roster as it is. */
  warScore: CompoRosterScore | null;
  /** WAR only: false when the persisted summary and member rows disagree, so nothing is scored. */
  warSnapshotConsistent: boolean;
  playerNames: Record<string, string>;
  refreshLine: string | null;
  /** One entry per member or war position, for the weight-bucket table; null is unknown. */
  memberWeights: Array<number | null>;
  /** Null for automatic planning. */
  target: CompoAdviceTarget | null;
};

/** A leader-chosen total-weight band, named by its upper bound so the choice survives a republished reference. */
export type CompoAdviceTarget = {
  bandMax: number;
  /** Null when the current reference has no such band or no longer supports it. */
  band: CompoReferenceBand | null;
  /** Null when there is no roster it could be planned from. */
  plan: CompoTargetBandPlan | null;
};

export type CompoAdviceEmptyResult = {
  kind: "empty";
  mode: CompoAdviceMode;
  trackedClanTags: string[];
  trackedClanChoices: Array<{ tag: string; name: string }>;
  clanTag: string | null;
  clanName: string | null;
  message: string;
  refreshLine: string | null;
};

export type CompoAdviceReadResult = CompoAdviceReadyResult | CompoAdviceEmptyResult;

function buildPersistedRefreshLine(latestSourceSyncedAt: Date | null): string {
  if (!latestSourceSyncedAt) {
    return "Roster data refreshed: (not available)";
  }
  return `Roster data refreshed: <t:${Math.floor(latestSourceSyncedAt.getTime() / 1000)}:F>`;
}

function buildNoTrackedClansMessage(input: { mode: CompoAdviceMode }): string {
  return [
    `Mode: **${input.mode.toUpperCase()}**`,
    `No tracked clans are configured for DB-backed ${input.mode.toUpperCase()} advice.`,
  ].join("\n");
}

function buildNoTargetMessage(input: {
  mode: CompoAdviceMode;
  targetTag: string;
  knownTags: string[];
}): string {
  const lines = [
    `Mode: **${input.mode.toUpperCase()}**`,
    `No tracked clan matched tag \`#${input.targetTag}\`.`,
  ];
  if (input.knownTags.length > 0) {
    lines.push(`Known tags in this mode: ${input.knownTags.map((tag) => `#${tag}`).join(", ")}`);
  }
  return lines.join("\n");
}

/** Purpose: count rushed ACTUAL members: town hall above the one their scheme weight bucket is named for. */
export function countRushedCompoMembers(
  members: readonly CompoActualStateMemberContext[],
  scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
): number {
  return members.filter((member) => {
    if (member.townHall === null || member.resolvedBucket === null) return false;
    const impliedTownHall = getSchemeImpliedTownHall(scheme, member.resolvedBucket);
    return impliedTownHall !== null && member.townHall > impliedTownHall;
  }).length;
}

function sumKnown(weights: readonly (number | null)[]): number {
  return weights.reduce<number>((total, weight) => total + (weight ?? 0), 0);
}

/** Infer a bounded, explicitly conditional estimate only for a nearly complete ACTUAL roster. */
function inferPartialRosterWeights(
  input: CompoCompletionInput,
  population: CompoReferencePopulation,
): Record<string, number> | null {
  const missing = input.members.filter((member) => {
    const hasFallback = Object.keys(input.fallbackWeights ?? {}).some((tag) => normalizeFwaTag(tag) === normalizeFwaTag(member.playerTag));
    return (member.weight === null || member.weight <= 0) && !hasFallback;
  });
  const knownCount = input.members.length - missing.length;
  if (input.members.length !== COMPO_ROSTER_SIZE || missing.length === 0 || missing.length > 3 || knownCount < COMPO_ROSTER_SIZE - 3) return null;
  const otherRosters = population.rosters.filter((roster) => normalizeFwaTag(roster.clanTag) !== normalizeFwaTag(input.clanTag ?? ""));

  // Use an empirical per-account weight from this generation, not a guessed reference row. The planner labels these
  // as assumptions and all factual roster fields stay null.
  const observed = otherRosters.flatMap((roster) => roster.weights).filter((weight) =>
    Number.isFinite(weight) && weight > 0 && ACTIVE_COMPO_WEIGHT_SCHEME.bands.some(
      (band) => weight >= band.minInclusive && weight <= band.maxInclusive,
    ),
  ).sort((left, right) => left - right);
  if (observed.length < COMPO_ROSTER_SIZE * 5) return null;
  const percentile = (p: number) => observed[Math.floor((observed.length - 1) * p)]!;
  const low = percentile(0.1);
  const estimate = percentile(0.5);
  const high = percentile(0.9);
  if (!(low > 0 && low <= estimate && estimate <= high)) return null;
  const fallbackByTag = new Map(
    Object.entries(input.fallbackWeights ?? {}).map(([tag, weight]) => [normalizeFwaTag(tag), weight]),
  );
  const knownTotal = input.members.reduce((total, member) => {
    const evidence = member.weight !== null && member.weight > 0
      ? member.weight
      : fallbackByTag.get(normalizeFwaTag(member.playerTag)) ?? 0;
    return total + evidence;
  }, 0);
  const projectedTotal = knownTotal + missing.length * estimate;
  const observedTotals = otherRosters.map((roster) => sumKnown(roster.weights));
  if (observedTotals.length === 0 || projectedTotal < Math.min(...observedTotals) || projectedTotal > Math.max(...observedTotals)) return null;
  if (!(population.bands ?? []).some((band) =>
    isCompoReferenceBandSupported(band) && projectedTotal >= band.weightMinInclusive && projectedTotal <= band.weightMaxInclusive,
  )) return null;
  return Object.fromEntries(missing.map((member) => [member.playerTag, estimate]));
}

/** Coverage is what the comparison really has: the other clans' rosters and the totals they span. */
function toReference(reference: CompoOperationalReference, clanTag: string): CompoAdviceReference {
  if (reference.status !== "ELIGIBLE") {
    return { status: "UNAVAILABLE", ageDays: reference.ageDays, reason: reference.reason };
  }
  const own = normalizeFwaTag(clanTag);
  const totals = reference.population.rosters
    .filter((roster) => normalizeFwaTag(roster.clanTag) !== own)
    .map((roster) => sumKnown(roster.weights));
  return {
    status: "ELIGIBLE",
    ageDays: reference.ageDays,
    dataDateIso: reference.population.provenance.evaluationAtIso,
    publishedAtIso: reference.population.provenance.publishedAtIso ?? null,
    bands: reference.population.bands ?? [],
    rosterCount: totals.length,
    totalWeightRange: totals.length > 0 ? { min: Math.min(...totals), max: Math.max(...totals) } : null,
  };
}

/** The war roster writer stores a summary row and its members together; a disagreement means neither can be scored. */
function isWarSnapshotConsistent(
  parent: { rosterSize: number; hasUnresolvedWeights: boolean; totalEffectiveWeight: number | null },
  rows: ReadonlyArray<{ position: number; effectiveWeight: number | null; effectiveWeightStatus: string }>,
): boolean {
  if (parent.rosterSize !== rows.length) return false;
  // A full roster is scored, so it must be exactly the war positions 1 to 50.
  if (
    rows.length === COMPO_ROSTER_SIZE &&
    (new Set(rows.map((row) => row.position)).size !== COMPO_ROSTER_SIZE ||
      !rows.every((row) => Number.isInteger(row.position) && row.position >= 1 && row.position <= COMPO_ROSTER_SIZE))
  ) {
    return false;
  }
  const unresolved = rows.some((row) => row.effectiveWeightStatus === "UNRESOLVED_TRAILING_ZERO");
  if (parent.hasUnresolvedWeights !== unresolved) return false;
  if (rows.length !== COMPO_ROSTER_SIZE || unresolved) return true;
  return parent.totalEffectiveWeight === sumKnown(rows.map((row) => row.effectiveWeight));
}

function buildActualRoster(clan: CompoActualStateClanContext, input: CompoCompletionInput): CompoAdviceRoster {
  const weights = clan.members.map((member) => member.resolvedWeight);
  return {
    mode: "actual",
    membership: input.membership,
    memberCount: clan.members.length,
    resolvedWeight: sumKnown(weights),
    ...summarizeCompoWeights(ACTIVE_COMPO_WEIGHT_SCHEME, weights),
    fallbackWeightCount: Object.keys(input.fallbackWeights ?? {}).length,
    deferredWeightCount: clan.members.filter((member) => member.resolvedWeightSource === "defer").length,
    estimatedWeightCount: 0,
    rushedCount: countRushedCompoMembers(clan.members),
  };
}

/** Purpose: search the chosen band, letting other events run between steps. */
async function planTarget(
  planner: CompoRosterCompletionPlanner,
  population: CompoReferencePopulation,
  completion: CompoCompletionResult | null,
  clanTag: string,
  bandMax: number,
): Promise<CompoAdviceTarget> {
  // Checked against the reference loaded now: a chosen band can lose its support when a new one is published.
  const band =
    (population.bands ?? []).find(
      (entry) => entry.weightMaxInclusive === bandMax && isCompoReferenceBandSupported(entry),
    ) ?? null;
  if (!band || completion?.status !== "PLANNED") return { bandMax, band, plan: null };
  const own = normalizeFwaTag(clanTag);
  const references = population.rosters
    .filter((roster) => normalizeFwaTag(roster.clanTag) !== own)
    .map((roster) => [...roster.weights]);
  const steps = planCompoTargetBandSteps({
    scorer: planner.scorerFor(clanTag),
    band,
    incoming: compoTypicalBucketWeights(references, ACTIVE_COMPO_WEIGHT_SCHEME),
    members: completion.memberWeights,
    startingRecruits:
      completion.scenarios.find((scenario) => scenario.kind === "confirmed_only")?.plans.map((plan) => plan.recruitWeights) ?? [],
  });
  let step = steps.next();
  while (!step.done) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    step = steps.next();
  }
  return { bandMax, band, plan: step.value };
}

/**
 * Purpose: composition advice from persisted ACTUAL and WAR snapshots, scored against the one operational reference.
 * Facts are always shown; anything that needs a reference is withheld while none is eligible.
 */
export class CompoAdviceService {
  private readonly actualStateService = new CompoActualStateService();
  private readonly warStateService = new CompoWarStateService();

  constructor(private readonly references: Pick<CompoOperationalReferenceService, "load"> = new CompoOperationalReferenceService()) {}

  async readAdvice(input: {
    guildId?: string | null;
    targetTag: string;
    mode: CompoAdviceMode;
    /** ACTUAL only: plan into this band instead of the best-fit one. */
    targetBandMax?: number | null;
  }): Promise<CompoAdviceReadResult> {
    const targetTag = normalizeTag(input.targetTag);
    const empty = (
      values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string },
    ): CompoAdviceEmptyResult => ({
      kind: "empty",
      mode: input.mode,
      trackedClanTags: [],
      trackedClanChoices: [],
      clanTag: null,
      clanName: null,
      refreshLine: buildPersistedRefreshLine(null),
      ...values,
    });

    if (!targetTag) {
      return empty({ message: buildNoTargetMessage({ mode: input.mode, targetTag: "", knownTags: [] }) });
    }
    return input.mode === "actual"
      ? this.readActual(input.guildId ?? null, targetTag, input.targetBandMax ?? null, empty)
      : this.readWar(targetTag, empty);
  }

  private async readActual(
    guildId: string | null,
    targetTag: string,
    targetBandMax: number | null,
    empty: (values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string }) => CompoAdviceEmptyResult,
  ): Promise<CompoAdviceReadResult> {
    const context = await loadCompoActualStateContext(guildId);
    const trackedClanChoices = context.clans.map((clan) => ({ tag: clan.clanTag, name: clan.clanName }));
    if (context.trackedClanTags.length === 0) {
      return empty({ message: buildNoTrackedClansMessage({ mode: "actual" }) });
    }
    const clan = context.clans.find((row) => row.clanTag === targetTag);
    const refreshLine = buildPersistedRefreshLine(context.latestSourceSyncedAt);
    if (!clan) {
      return empty({
        trackedClanTags: context.trackedClanTags,
        trackedClanChoices,
        message: buildNoTargetMessage({ mode: "actual", targetTag, knownTags: context.trackedClanTags }),
        refreshLine,
      });
    }

    const completionInput = buildCompoActualCompletionInput(clan);
    const playerNames: Record<string, string> = Object.fromEntries(
      clan.members.map((member) => [member.playerTag, member.playerName]),
    );
    const reference = await this.references.load();
    let completion: CompoCompletionResult | null = null;
    let target: CompoAdviceTarget | null = null;
    if (reference.status === "ELIGIBLE") {
      let planned = completionInput;
      if (completionInput.membership === "confirmed" && clan.members.length < 50) {
        try {
          const cwl = await loadCompoCwlReturners({
            guildId,
            clanTag: clan.clanTag,
            memberTags: clan.members.map((member) => member.playerTag),
          });
          Object.assign(playerNames, cwl.playerNames);
          planned = {
            ...completionInput,
            returners: cwl.returners,
            fallbackWeights: { ...completionInput.fallbackWeights, ...cwl.fallbackWeights },
          };
        } catch (error) {
          // Returners are an optional what-if; advice for the confirmed roster does not depend on them.
          logDozzle("warn", `[compo-advice] event=cwl_returners_unavailable error=${formatError(error)}`);
        }
      }
      const planner = createCompoRosterCompletionPlanner(reference.population);
      const inferredWeights = targetBandMax === null && completionInput.membership === "confirmed"
        ? inferPartialRosterWeights(planned, reference.population)
        : null;
      if (inferredWeights) planned = { ...planned, assumedWeights: { ...planned.assumedWeights, ...inferredWeights } };
      completion = planner.plan(planned);
      if (targetBandMax !== null) {
        target = await planTarget(planner, reference.population, completion, clan.clanTag, targetBandMax);
      }
    }

    return {
      kind: "ready",
      mode: "actual",
      trackedClanTags: context.trackedClanTags,
      trackedClanChoices,
      clanTag: clan.clanTag,
      clanName: clan.clanName,
      roster: buildActualRoster(clan, completionInput),
      reference: toReference(reference, clan.clanTag),
      completion,
      warScore: null,
      warSnapshotConsistent: true,
      playerNames,
      refreshLine,
      memberWeights: clan.members.map((member) => member.resolvedWeight),
      target,
    };
  }

  /** WAR reads the persisted war roster only: a position without a row is missing data, never a clan vacancy. */
  private async readWar(
    targetTag: string,
    empty: (values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string }) => CompoAdviceEmptyResult,
  ): Promise<CompoAdviceReadResult> {
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { tag: true, name: true },
    });
    const clans = tracked.flatMap((row) => {
      const tag = normalizeFwaTag(row.tag);
      return tag ? [{ tag, name: row.name?.trim() || tag }] : [];
    });
    const trackedClanTags = clans.map((clan) => clan.tag);
    if (trackedClanTags.length === 0) {
      return empty({ message: buildNoTrackedClansMessage({ mode: "war" }) });
    }
    // One snapshot for both tables, so a roster rebuild cannot land between the summary and its members.
    const [parents, members] = await prisma.$transaction(
      [
        prisma.fwaTrackedClanWarRosterCurrent.findMany({ where: { clanTag: { in: trackedClanTags } } }),
        prisma.fwaTrackedClanWarRosterMemberCurrent.findMany({
          where: { clanTag: targetTag },
          orderBy: [{ position: "asc" }],
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const parentByTag = new Map(parents.map((row) => [row.clanTag, row]));
    const trackedClanChoices = clans.map((clan) => ({
      tag: clan.tag,
      name: parentByTag.get(clan.tag)?.clanName?.trim() || clan.name,
    }));
    const choice = trackedClanChoices.find((clan) => clan.tag === targetTag);
    const parent = parentByTag.get(targetTag);
    const refreshLine = buildPersistedRefreshLine(parent?.sourceUpdatedAt ?? parent?.observedAt ?? null);
    if (!choice || !parent) {
      return empty({
        trackedClanTags,
        trackedClanChoices,
        clanTag: choice?.tag ?? null,
        clanName: choice?.name ?? null,
        message: choice
          ? [`Mode: **WAR**`, "No persisted war roster for this clan. Refresh to check for one."].join("\n")
          : buildNoTargetMessage({ mode: "war", targetTag, knownTags: trackedClanTags }),
        refreshLine,
      });
    }

    const rows = members.filter((row) => row.clanTag === targetTag);
    const scoring: CompoScoringMember[] = rows.map((row) => ({
      playerTag: row.playerTag,
      weight:
        row.effectiveWeightStatus !== "UNRESOLVED_TRAILING_ZERO" && (row.effectiveWeight ?? 0) > 0
          ? row.effectiveWeight
          : null,
    }));
    const weights = scoring.map((member) => member.weight);
    const reference = await this.references.load();
    const consistent = isWarSnapshotConsistent(parent, rows);
    if (!consistent) logDozzle("warn", `[compo-advice] event=war_snapshot_inconsistent clan=${choice.tag}`);
    const warScore =
      consistent && reference.status === "ELIGIBLE"
        ? createCompoRosterScorer(reference.population, { excludeClanTag: targetTag }).evaluate(scoring)
        : null;

    return {
      kind: "ready",
      mode: "war",
      trackedClanTags,
      trackedClanChoices,
      clanTag: choice.tag,
      clanName: choice.name,
      roster: {
        mode: "war",
        membership: "confirmed",
        memberCount: rows.length,
        resolvedWeight: sumKnown(weights),
        ...summarizeCompoWeights(ACTIVE_COMPO_WEIGHT_SCHEME, weights),
        fallbackWeightCount: 0,
        deferredWeightCount: 0,
        estimatedWeightCount: rows.filter((row) => row.effectiveWeightStatus === "FILLED_FROM_LOWER_BLOCK").length,
        rushedCount: null,
      },
      reference: toReference(reference, choice.tag),
      completion: null,
      warScore,
      warSnapshotConsistent: consistent,
      playerNames: Object.fromEntries(rows.map((row) => [row.playerTag, row.playerName])),
      refreshLine,
      memberWeights: weights,
      target: null,
    };
  }

  async refreshAdvice(input: {
    guildId?: string | null;
    targetTag: string;
    mode: CompoAdviceMode;
    targetBandMax?: number | null;
  }): Promise<CompoAdviceReadResult> {
    if (input.mode === "actual") {
      await this.actualStateService.refreshState(input.guildId ?? null, { view: "auto" });
    } else {
      await this.warStateService.refreshState(input.guildId ?? null);
    }

    return this.readAdvice(input);
  }
}

export const buildNoTrackedClansContentForTest = buildNoTrackedClansMessage;
export const buildNoTargetContentForTest = buildNoTargetMessage;
